import { createPrivateKey, X509Certificate } from 'node:crypto';
import { request } from 'node:https';
import { createSecureContext } from 'node:tls';
import { gzipSync, gunzipSync } from 'node:zlib';
import forge from 'node-forge';
import { DOMParser } from '@xmldom/xmldom';
import { SignedXml } from 'xml-crypto';
import { z } from 'zod';
import type { FiscalProfile, FiscalService } from './database.js';

export type Environment = 'homologacao'|'producao';
export const nfseEnvironment = z.enum(['homologacao','producao']);
const base = {
  homologacao:'https://sefin.producaorestrita.nfse.gov.br/API/SefinNacional/',
  producao:'https://sefin.nfse.gov.br/SefinNacional/',
} as const;
const namespace = 'http://www.sped.fazenda.gov.br/nfse';
const sha256 = 'http://www.w3.org/2001/04/xmlenc#sha256';
const canonical = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
const escapeXml = (value:string) => value.replace(/[<>&"']/g,char => ({
  '<':'&lt;', '>':'&gt;', '&':'&amp;', '"':'&quot;', "'":'&apos;',
})[char]!);
const element = (tag:string,value?:string|null) => value ? `<${tag}>${escapeXml(value)}</${tag}>` : '';

function digitsMatch(value: string, weights: number[]) {
  const sum = weights.reduce((acc,weight,index) => acc + Number(value[index])*weight,0);
  const digit = sum % 11 < 2 ? 0 : 11-sum%11;
  return Number(value[weights.length]) === digit;
}
export function validTaxId(value:string) {
  if (/^(\d)\1+$/.test(value)) return false;
  if (/^\d{11}$/.test(value)) return digitsMatch(value,[10,9,8,7,6,5,4,3,2]) && digitsMatch(value,[11,10,9,8,7,6,5,4,3,2]);
  return /^\d{14}$/.test(value) && digitsMatch(value,[5,4,3,2,9,8,7,6,5,4,3,2]) &&
    digitsMatch(value,[6,5,4,3,2,9,8,7,6,5,4,3,2]);
}

function findCnpjInSan(node:forge.asn1.Asn1): string|undefined {
  if (!Array.isArray(node.value)) return;
  const [name,value] = node.value;
  if (name?.type === forge.asn1.Type.OID && typeof name.value === 'string' &&
      forge.asn1.derToOid(name.value) === '2.16.76.1.3.3') {
    const first = Array.isArray(value?.value) ? value.value[0] : value;
    if (typeof first?.value === 'string') return first.value.match(/\d{14}/)?.[0];
  }
  for (const child of node.value) {
    const cnpj = findCnpjInSan(child);
    if (cnpj) return cnpj;
  }
}

export function readCertificate(pfx:Buffer,password:string,cnpj:string) {
  createSecureContext({pfx,passphrase:password});
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString('binary')),false,password);
  const oids = forge.pki.oids;
  const keys = [oids.pkcs8ShroudedKeyBag,oids.keyBag].flatMap(oid => p12.getBags({bagType:oid})[oid] ?? []);
  const certs = p12.getBags({bagType:oids.certBag})[oids.certBag] ?? [];
  for (const {key} of keys) {
    if (!key) continue;
    const privatePem = forge.pki.privateKeyToPem(key);
    const privateKey = createPrivateKey(privatePem);
    if (privateKey.asymmetricKeyType!=='rsa') continue;
    for (const {cert} of certs) {
      if (!cert) continue;
      const publicPem = forge.pki.certificateToPem(cert);
      const x509 = new X509Certificate(publicPem);
      if (!x509.checkPrivateKey(privateKey) || x509.ca) continue;
      const extension = cert.getExtension('subjectAltName');
      const san = extension && typeof extension === 'object' && 'value' in extension ? extension.value : undefined;
      const cn = cert.subject.getField('CN')?.value;
      const issuerId = (typeof san==='string' && findCnpjInSan(forge.asn1.fromDer(san))) ||
        (typeof cn==='string' ? cn.match(/:(\d{14})\s*$/)?.[1] : undefined);
      if (issuerId!==cnpj) throw new Error('O CNPJ do certificado não coincide com o cadastro.');
      if (Date.parse(x509.validFrom)>Date.now() || Date.parse(x509.validTo)<=Date.now())
        throw new Error('O certificado está fora da validade.');
      return {privatePem,publicPem,expiresAt:new Date(x509.validTo).toISOString(),fingerprint:x509.fingerprint256};
    }
  }
  throw new Error('Use um certificado A1 com chave privada RSA.');
}

const taxAmount = z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Informe um valor com até duas casas decimais.');
export const dpsInput = z.object({
  serviceId:z.uuid(), competency:z.iso.date(), municipality:z.string().regex(/^\d{7}$/, 'Informe o código IBGE com 7 dígitos.'),
  recipientName:z.string().trim().min(2).max(150), recipientTaxId:z.string().refine(validTaxId,'CPF ou CNPJ do tomador inválido.'),
  description:z.string().trim().min(3).max(2000).refine(s=>!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(s)),
  amount:taxAmount.refine(s=>Number(s)>0,'O valor precisa ser maior que zero.'),
  retention:z.enum(['1','2']),
  issRate:z.union([z.literal(''),z.string().regex(/^\d(\.\d{1,2})?$/, 'Confira o formato da alíquota do ISS.')]),
  totalTax:z.discriminatedUnion('mode',[
    z.object({mode:z.literal('omit')}),
    z.object({mode:z.literal('amount'),federal:taxAmount,state:taxAmount,municipal:taxAmount}),
    z.object({mode:z.literal('simples'),percent:taxAmount.refine(s=>Number(s)<100)}),
  ]),
});
export type DpsInput = z.infer<typeof dpsInput>;

export function buildDps(
  profile: FiscalProfile, service: FiscalService, item: DpsInput,
  environment:Environment, identifier:string, number:number, issuedAt:Date,
) {
  const op = profile.tax_regime==='mei' ? '2' : profile.tax_regime==='simples' ? '3' : '1';
  const group = item.totalTax;
  const money = (value:string) => Number(value).toFixed(2);
  const totalTaxes = group.mode==='omit' ? '<indTotTrib>0</indTotTrib>' :
    group.mode==='simples' ? element('pTotTribSN',money(group.percent)) :
      `<vTotTrib>${element('vTotTribFed',money(group.federal))}${element('vTotTribEst',money(group.state))}${element('vTotTribMun',money(group.municipal))}</vTotTrib>`;
  const stamp = issuedAt.toISOString().slice(0,19)+'+00:00';
  const idTag = item.recipientTaxId.length===11 ? 'CPF' : 'CNPJ';
  // The November 2026 restricted schema requires these on infDPS for a regular invoice.
  const restricted=environment==='homologacao';
  const nbs=element('cNBS',service.nbs_code);
  const description=element('xDescServ',item.description);
  return `<DPS xmlns="${namespace}" versao="1.01"><infDPS Id="${identifier}">`+
    `<tpAmb>${environment==='producao'?1:2}</tpAmb><dhEmi>${stamp}</dhEmi><verAplic>VittaDesk-1</verAplic>`+
    element('serie',profile.dps_series)+element('nDPS',String(number))+element('dCompet',item.competency)+
    '<tpEmit>1</tpEmit>'+(restricted?'<finNFSe>0</finNFSe>':'')+element('cLocEmi',profile.municipality)+
    `<prest>${element('CNPJ',profile.cnpj)}${element('IM',profile.municipal_registration)}`+
    `<regTrib><opSimpNac>${op}</opSimpNac>${op==='3'?element('regApTribSN',profile.simples_calculation):''}<regEspTrib>0</regEspTrib></regTrib></prest>`+
    `<toma>${element(idTag,item.recipientTaxId)}${element('xNome',item.recipientName)}</toma>`+(restricted?'<indDest>0</indDest>':'')+
    `<serv><locPrest>${element('cLocPrestacao',item.municipality)}</locPrest><cServ>${element('cTribNac',service.national_code)}`+
    `${element('cTribMun',service.municipal_code)}${restricted ? nbs+description : description+nbs}</cServ></serv>`+
    `<valores><vServPrest>${element('vServ',money(item.amount))}</vServPrest><trib><tribMun><tribISSQN>1</tribISSQN>`+
    `${element('tpRetISSQN',item.retention)}${element('pAliq',item.issRate ? money(item.issRate) : '')}</tribMun>`+
    `<totTrib>${totalTaxes}</totTrib></trib></valores></infDPS></DPS>`;
}

export function signDps(xml:string,certificate:{ privatePem:string;publicPem:string }) {
  const sig = new SignedXml({privateKey:certificate.privatePem,publicCert:certificate.publicPem,
    signatureAlgorithm:'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',canonicalizationAlgorithm:canonical,
    getKeyInfoContent:SignedXml.getKeyInfoContent});
  const reference = "/*[local-name(.)='DPS']/*[local-name(.)='infDPS']";
  sig.addReference({xpath:reference, digestAlgorithm:sha256,
    transforms:['http://www.w3.org/2000/09/xmldsig#enveloped-signature',canonical]});
  sig.computeSignature(xml,{location:{reference,action:'after'}});
  return sig.getSignedXml();
}

type Credential = { pfx:string; password:string };
type Reply = { status:number; data:Record<string,unknown> };
export function nationalRequest(environment:Environment, path:string, credential:Credential, body?:object):Promise<Reply> {
  const payload = body && JSON.stringify(body);
  return new Promise((resolve,reject) => {
    const req = request(new URL(path,base[environment]),{
      method:payload ? 'POST' : 'GET',
      pfx:Buffer.from(credential.pfx,'base64'), passphrase:credential.password,
      signal:AbortSignal.timeout(25_000),
      headers:{Accept:'application/json',...(payload?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload)}:{})},
    },res=>{
      const chunks:Buffer[]=[];
      let bytes=0;
      res.on('data',(chunk:Buffer)=>{
        bytes+=chunk.length;
        if (bytes>3_000_000) { req.destroy(new Error('Resposta grande da SEFIN.')); return; }
        chunks.push(chunk);
      });
      res.on('error',reject);
      res.on('end',()=>{
        let parsed:unknown;
        try { parsed=JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { parsed=null; }
        resolve({status:res.statusCode??500,data:typeof parsed==='object'&&parsed!==null ? parsed as Record<string,unknown> : {}});
      });
    });
    req.on('error',reject);
    req.end(payload);
  });
}

export function packDps(xml:string) {
  return {dpsXmlGZipB64:gzipSync(Buffer.from(xml,'utf8')).toString('base64')};
}
export function authorizedResult(data:Record<string,unknown>) {
  const key=data.chaveAcesso;
  if (typeof key!=='string' || !/^\d{50}$/.test(key)) return null;
  const zip=data.nfseXmlGZipB64;
  let xml:string|null=null;
  if (typeof zip==='string') {
    try {
      const decoded=gunzipSync(Buffer.from(zip,'base64'),{maxOutputLength:6_000_000}).toString('utf8');
      if (!/<!\s*(DOCTYPE|ENTITY)\b/i.test(decoded)) {
        const root=new DOMParser({onError:(_severity,message)=>{throw new Error(message);}})
          .parseFromString(decoded,'application/xml').documentElement;
        const info=root?.getElementsByTagNameNS(namespace,'infNFSe')[0];
        if (root?.localName==='NFSe' && root.namespaceURI===namespace && info?.getAttribute('Id')==='NFS'+key) xml=decoded;
      }
    } catch { /* recovery remains available through the access key */ }
  }
  return {status:'authorized' as const,access_key:key,nfse_xml:xml,response_detail:null};
}
export function rejectionDetail(reply:Reply) {
  const errors = reply.data.erros;
  if (!Array.isArray(errors)) return null;
  return errors.flatMap(err => {
    if (!err || typeof err!=='object') return [];
    return [err.Codigo??err.codigo,err.Descricao??err.descricao,err.Complemento??err.complemento]
      .filter(v=>typeof v==='string').join(' ');
  }).filter(Boolean).join(' · ').slice(0,1200) || null;
}
