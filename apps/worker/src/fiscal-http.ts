import { z } from 'zod';
import { ClinicError, clinicPost } from './clinic-http.js';
import { db, decrypt, encrypt, required, result } from './config.js';
import { authorizedResult, buildDps, dpsInput, nationalRequest, nfseEnvironment, packDps, readCertificate, rejectionDetail, signDps } from './nfse.js';
import type { FiscalDocument } from './database.js';

const managers = ['admin','manager'];
const scope = z.object({clinicId:z.uuid()});
const context = (clinicId:string,cnpj:string) => `nfse-cert:${clinicId}:${cnpj}`;
const credentialSchema = z.object({ pfx:z.string(),password:z.string() });
const view = (document:FiscalDocument) => ({
  id:document.id,status:document.status,dps_id:document.dps_id,access_key:document.access_key,response_detail:document.response_detail,
});

async function configuration(clinicId:string) {
  const profile = result(await db.from('clinic_fiscal_profiles').select('*').eq('clinic_id',clinicId).maybeSingle());
  if (!profile) throw new ClinicError('Salve os dados fiscais em Configurações.');
  return profile;
}

async function credentialFor(clinicId:string,cnpj:string) {
  const row = result(await db.from('clinic_fiscal_certificates').select('cnpj,credential,expires_at')
    .eq('clinic_id',clinicId).maybeSingle());
  if (!row || row.cnpj!==cnpj || Date.parse(row.expires_at)<=Date.now())
    throw new ClinicError('Cadastre um certificado A1 válido para o CNPJ do emitente.');
  return credentialSchema.parse(JSON.parse(decrypt(row.credential,context(clinicId,cnpj))));
}

async function documentFor(clinicId:string,id:string) {
  const row = result(await db.from('nfse_documents').select('*').eq('clinic_id',clinicId).eq('id',id).maybeSingle());
  if (!row) throw new ClinicError('Documento não encontrado nesta clínica.',404);
  return row;
}

async function saveDocument(clinicId:string,id:string,patch:Partial<FiscalDocument>) {
  const row = result(await db.from('nfse_documents').update(patch).eq('clinic_id',clinicId)
    .eq('id',id).neq('status','authorized').select('*').maybeSingle());
  return row ?? documentFor(clinicId,id);
}

clinicPost('/fiscal/certificate',scope.extend({
  pfx:z.base64().min(8).max(170_000),password:z.string().max(240),
}),managers,async ({clinicId,pfx,password},res) => {
  const profile = await configuration(clinicId);
  let certificate;
  try { certificate=readCertificate(Buffer.from(pfx,'base64'),password,profile.cnpj); } catch (error) {
    const safe = ['O CNPJ do certificado não coincide com o cadastro.','O certificado está fora da validade.',
      'Use um certificado A1 com chave privada RSA.'];
    throw new ClinicError(error instanceof Error && safe.includes(error.message) ? error.message :
      'Não foi possível abrir o A1. Verifique o arquivo PFX/P12 e a senha.');
  }
  const meta={clinic_id:clinicId,cnpj:profile.cnpj,expires_at:certificate.expiresAt,fingerprint:certificate.fingerprint};
  result(await db.from('clinic_fiscal_certificates').upsert({
    ...meta,credential:encrypt(JSON.stringify({pfx,password}),context(clinicId,profile.cnpj)),
  }));
  res.json(meta);
});

clinicPost('/fiscal/issue',scope.extend({
  requestId:z.uuid(),environment:nfseEnvironment,confirmProduction:z.boolean().default(false),input:dpsInput,
}),managers,async ({clinicId,requestId,environment,confirmProduction,input},res) => {
  if (environment==='producao'&&!confirmProduction) throw new ClinicError('Confirme a emissão oficial em produção.');
  const existing = result(await db.from('nfse_documents').select('*').eq('clinic_id',clinicId).eq('request_id',requestId).maybeSingle());
  if (existing) { res.json(view(existing)); return; }
  const [profile,service] = await Promise.all([
    configuration(clinicId),
    db.from('fiscal_services').select('*').eq('clinic_id',clinicId).eq('id',input.serviceId).maybeSingle().then(result),
  ]);
  if (!service) throw new ClinicError('Selecione um serviço cadastrado nesta clínica.');
  if (Number(profile.dps_series)>89999) throw new ClinicError('Use uma série da DPS entre 1 e 89999.');
  if (input.totalTax.mode==='simples' && profile.tax_regime!=='simples')
    throw new ClinicError('O percentual do Simples exige regime ME/EPP no cadastro fiscal.');
  if (input.competency>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Sao_Paulo',dateStyle:'short'}).format(new Date()))
    throw new ClinicError('A competência não pode ser futura.');
  const credential = await credentialFor(clinicId,profile.cnpj);
  const certificate = readCertificate(Buffer.from(credential.pfx,'base64'),credential.password,profile.cnpj);
  const [claim] = required(await db.rpc('claim_nfse',{
    p_clinic:clinicId,p_request:requestId,p_environment:environment,p_cnpj:profile.cnpj,p_municipality:profile.municipality,
    p_series:profile.dps_series,p_recipient:input.recipientName,p_total:Number(input.amount),
  }));
  if (!claim.created) { res.json(view(await documentFor(clinicId,claim.document_id))); return; }
  let patch:Partial<FiscalDocument>;
  let signed:string;
  try {
    signed=signDps(buildDps(profile,service,input,environment,claim.identifier,claim.number,new Date()),certificate);
  } catch {
    patch={status:'rejected',response_detail:'A DPS não pôde ser assinada. Revise os dados e o certificado.'};
    res.json(view(await saveDocument(clinicId,claim.document_id,patch))); return;
  }
  try {
    const reply = await nationalRequest(environment,'nfse',credential,packDps(signed));
    const authorized = authorizedResult(reply.data);
    const rejection = rejectionDetail(reply);
    if (reply.status<300 && authorized) patch=authorized;
    else if ([400,401,403,422].includes(reply.status) && rejection && !/duplic|já.*emitid|já.*exist|mesm[oa].*dps/i.test(rejection))
      patch={status:'rejected',response_detail:rejection};
    else patch={status:'uncertain',response_detail:'Consulte o retorno pelo identificador da DPS antes de emitir novamente.'};
  } catch {
    patch={status:'uncertain',response_detail:'A SEFIN não devolveu um resultado. Consulte a DPS antes de emitir novamente.'};
  }
  res.json(view(await saveDocument(clinicId,claim.document_id,patch)));
});

async function reconcile(document:FiscalDocument) {
  const credential = await credentialFor(document.clinic_id,document.issuer_cnpj);
  let key = document.access_key;
  if (!key) {
    const reply = await nationalRequest(document.environment,`dps/${document.dps_id}`,credential);
    key=authorizedResult(reply.data)?.access_key ?? null;
  }
  if (!key) return document;
  const reply = await nationalRequest(document.environment,`nfse/${key}`,credential);
  const status=authorizedResult({...reply.data,chaveAcesso:key});
  if (!status) return document;
  if (document.status==='authorized') {
    if (status.nfse_xml) result(await db.from('nfse_documents').update({nfse_xml:status.nfse_xml})
      .eq('clinic_id',document.clinic_id).eq('id',document.id));
    return {...document,nfse_xml:status.nfse_xml??document.nfse_xml};
  }
  return saveDocument(document.clinic_id,document.id,status);
}

clinicPost('/fiscal/check',scope.extend({documentId:z.uuid()}),managers,async ({clinicId,documentId},res) => {
  const row=await documentFor(clinicId,documentId);
  try { res.json(view(await reconcile(row))); } catch (error) {
    if (error instanceof ClinicError) throw error;
    throw new ClinicError('A SEFIN não respondeu à consulta. Tente novamente mais tarde.',503);
  }
});

clinicPost('/fiscal/xml',scope.extend({documentId:z.uuid()}),managers,async ({clinicId,documentId},res) => {
  let row=await documentFor(clinicId,documentId);
  if (!row.nfse_xml) {
    try { row=await reconcile(row); } catch (error) {
      if (error instanceof ClinicError) throw error;
      throw new ClinicError('A SEFIN não respondeu à consulta do XML.',503);
    }
  }
  if (!row.nfse_xml) throw new ClinicError('O XML autorizado ainda não está disponível.',404);
  res.json({xml:row.nfse_xml,key:row.access_key});
});
