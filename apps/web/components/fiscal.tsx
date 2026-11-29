'use client';

import { useEffect, useState } from 'react';
import { Building2, FileCheck2, Plus, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { clinicRequest } from '@/lib/clinic-worker';
import { money, type Clinic } from '@/lib/model';
import { supabase } from '@/lib/supabase';
import { field, Heading, Modal } from './forms';

const regimes = {
  mei:'MEI',simples:'Simples Nacional (ME/EPP)',lucro_presumido:'Lucro Presumido',lucro_real:'Lucro Real',outro:'Outro (fora do Simples)',
};
type Profile = {
  legal_name:string;cnpj:string;partner_name:string;tax_regime:keyof typeof regimes;
  municipality:string;municipal_registration:string;dps_series:string;simples_calculation?:string|null;
};
type Certificate = {cnpj:string;expires_at:string;fingerprint:string};
type FiscalService = {
  id:string;name:string;description:string;national_code:string;municipal_code:string;nbs_code:string;default_price:number;
};
type FiscalNote = {
  id:string;environment:'homologacao'|'producao';dps_id:string;status:'processing'|'authorized'|'rejected'|'uncertain';
  recipient_name:string;total:number;access_key:string|null;response_detail:string|null;created_at:string;
};
const statusLabel = {processing:'Em processamento',authorized:'Autorizada',rejected:'Rejeitada',uncertain:'Aguardando consulta'};
const onlyDigits = (value:string) => value.replace(/\D/g,'');
const decimal = (value:string) => value.replace(',','.');
const brazilDate = new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeZone:'America/Sao_Paulo'});

async function readConfiguration(clinicId:string) {
  if (!supabase) return {profile:null,certificate:null};
  const [profile,certificate] = await Promise.all([
    supabase.from('clinic_fiscal_profiles').select('*').eq('clinic_id',clinicId).maybeSingle(),
    supabase.from('clinic_fiscal_certificates').select('cnpj,expires_at,fingerprint').eq('clinic_id',clinicId).maybeSingle(),
  ]);
  if (profile.error || certificate.error) throw new Error(profile.error?.message || certificate.error?.message);
  return {profile:profile.data as Profile|null,certificate:certificate.data as Certificate|null};
}

export function FiscalSettings({clinic,canManage}:{clinic:Clinic;canManage:boolean}) {
  const [profile,setProfile] = useState<Profile|null>(null);
  const [certificate,setCertificate] = useState<Certificate|null>(null);
  const [loaded,setLoaded] = useState(false);
  const [editing,setEditing] = useState(false);
  const [certOpen,setCertOpen] = useState(false);
  const [error,setError] = useState('');
  useEffect(()=>{
    if (!canManage || !supabase) return;
    let active=true;
    void readConfiguration(clinic.id).then(data=>{
      if (!active) return;
      setProfile(data.profile); setCertificate(data.certificate); setLoaded(true);
    }).catch(issue=>{ if (active) setError(issue.message); });
    return ()=>{active=false;};
  },[clinic.id,canManage]);
  const configured = certificate && certificate.cnpj===profile?.cnpj && Date.parse(certificate.expires_at)>Date.now();
  return <>
    <Heading title="Configurações" description="Dados fiscais e certificado digital da clínica." />
    {!canManage || !supabase ? <p className="empty">O cadastro fiscal está disponível para administradores e gestores.</p> :
      <div className="charts fiscal-settings">
        <section className="card record-panel">
          <span className="tile-icon blue"><Building2 size={21}/></span>
          <h2>Dados da clínica</h2>
          {profile ? <dl className="fiscal-details">
            <div><dt>Razão social</dt><dd>{profile.legal_name}</dd></div>
            <div><dt>CNPJ</dt><dd>{profile.cnpj}</dd></div>
            <div><dt>Sócio responsável</dt><dd>{profile.partner_name || '—'}</dd></div>
            <div><dt>Regime tributário</dt><dd>{regimes[profile.tax_regime]}</dd></div>
            <div><dt>Município (IBGE)</dt><dd>{profile.municipality}</dd></div>
          </dl> : <p>{loaded?'Cadastre os dados fiscais do emitente.':'Carregando dados fiscais…'}</p>}
          <Button onClick={()=>setEditing(true)} disabled={!loaded}>{profile?'Editar dados fiscais':'Cadastrar dados fiscais'}</Button>
        </section>
        <section className="card record-panel">
          <span className="tile-icon mint"><ShieldCheck size={21}/></span>
          <h2>Certificado digital A1</h2>
          <p>{configured ? `Válido até ${brazilDate.format(new Date(certificate.expires_at))}` :
            certificate ? 'O certificado precisa ser atualizado para o CNPJ cadastrado.' : 'Nenhum certificado cadastrado.'}</p>
          <Button onClick={()=>setCertOpen(true)} disabled={!profile}>{certificate?'Substituir certificado':'Adicionar certificado'}</Button>
        </section>
      </div>}
    {error && <p className="notice" role="alert">{error}</p>}
    {editing && <ProfileForm profile={profile} close={()=>setEditing(false)} save={async data=>{
      const {error} = await supabase!.from('clinic_fiscal_profiles').upsert({clinic_id:clinic.id,...data});
      if (error) throw new Error(error.message);
      setProfile(data);
    }}/>}
    {certOpen && <Modal title="Certificado digital A1" close={()=>setCertOpen(false)} onSave={async values=>{
      const file=values.get('certificate');
      if (!(file instanceof File) || file.size===0 || file.size>125_000) throw new Error('Selecione um PFX ou P12 de até 125 KB.');
      const bytes=new Uint8Array(await file.arrayBuffer());
      let contents='';
      for(let i=0;i<bytes.length;i+=8192) contents+=String.fromCharCode(...bytes.subarray(i,i+8192));
      setCertificate(await clinicRequest<Certificate>('/fiscal/certificate',{
        clinicId:clinic.id,pfx:btoa(contents),password:String(values.get('password')??''),
      }));
    }}>
      <div className="form-grid">
        <label className="wide">Arquivo do certificado<input name="certificate" type="file" accept=".pfx,.p12" required/></label>
        <label className="wide">Senha do certificado<input name="password" type="password" autoComplete="new-password" maxLength={240}/></label>
      </div>
    </Modal>}
  </>;
}

function ProfileForm({profile,close,save}:{profile:Profile|null;close:()=>void;save:(data:Profile)=>Promise<void>}) {
  const [regime,setRegime]=useState(profile?.tax_regime??'simples');
  return <Modal title="Dados fiscais da clínica" close={close} onSave={async values=>{
    const cnpj=onlyDigits(field(values,'cnpj'));
    if (cnpj.length!==14) throw new Error('O CNPJ precisa ter 14 dígitos.');
    const series=field(values,'dps_series');
    if (!/^\d{1,5}$/.test(series) || Number(series)<1 || Number(series)>89999) throw new Error('Use uma série da DPS entre 1 e 89999.');
    await save({
      legal_name:field(values,'legal_name'),cnpj,partner_name:field(values,'partner_name'),tax_regime:regime,
      municipality:field(values,'municipality'),municipal_registration:field(values,'municipal_registration'),
      dps_series:series,simples_calculation:regime==='simples'?field(values,'simples_calculation'):null,
    });
  }}>
    <div className="form-grid">
      <label className="wide">Razão social<input name="legal_name" required minLength={2} maxLength={150} defaultValue={profile?.legal_name}/></label>
      <label>CNPJ<input name="cnpj" inputMode="numeric" required maxLength={18} defaultValue={profile?.cnpj}/></label>
      <label>Sócio responsável<input name="partner_name" maxLength={150} defaultValue={profile?.partner_name}/></label>
      <label>Município do emitente (código IBGE)<input name="municipality" inputMode="numeric" required pattern="[0-9]{7}" defaultValue={profile?.municipality}/></label>
      <label>Inscrição municipal<input name="municipal_registration" maxLength={15} defaultValue={profile?.municipal_registration}/></label>
      <label>Regime tributário<select name="tax_regime" value={regime} onChange={event=>setRegime(event.target.value as Profile['tax_regime'])}>
        {Object.entries(regimes).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>
      <label>Série da DPS<input name="dps_series" inputMode="numeric" pattern="[0-9]{1,5}" required defaultValue={profile?.dps_series}/>
        <small>Use uma série própria para o VittaDesk.</small>
      </label>
      {regime==='simples'&&<label className="wide">Apuração no Simples<select name="simples_calculation" required defaultValue={profile?.simples_calculation??''}>
        <option value="">Selecione a forma de apuração</option>
        <option value="1">Tributos federais e ISS pelo Simples</option>
        <option value="2">Tributos federais pelo Simples, ISS fora do Simples</option>
        <option value="3">Tributos federais e ISS fora do Simples</option>
      </select></label>}
    </div>
  </Modal>;
}

const noteColumns='id,environment,dps_id,status,recipient_name,total,access_key,response_detail,created_at';
export function FiscalServices({clinic,canManage}:{clinic:Clinic;canManage:boolean}) {
  const [configuration,setConfiguration]=useState<{profile:Profile|null;certificate:Certificate|null}>({profile:null,certificate:null});
  const [services,setServices]=useState<FiscalService[]>([]);
  const [notes,setNotes]=useState<FiscalNote[]>([]);
  const [editing,setEditing]=useState<FiscalService|'new'|null>(null);
  const [issuing,setIssuing]=useState(false);
  const [loaded,setLoaded]=useState(false);
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  async function refreshNotes() {
    const response=await supabase!.from('nfse_documents').select(noteColumns).eq('clinic_id',clinic.id)
      .order('created_at',{ascending:false}).limit(100);
    if (response.error) throw new Error(response.error.message);
    setNotes(response.data as FiscalNote[]);
  }
  useEffect(()=>{
    if (!canManage || !supabase) return;
    let active=true;
    void Promise.all([
      readConfiguration(clinic.id),
      supabase.from('fiscal_services').select('*').eq('clinic_id',clinic.id).order('name'),
      supabase.from('nfse_documents').select(noteColumns).eq('clinic_id',clinic.id).order('created_at',{ascending:false}).limit(100),
    ]).then(([cfg,catalog,documents])=>{
      if (!active) return;
      if (catalog.error || documents.error) throw new Error(catalog.error?.message || documents.error?.message);
      setConfiguration(cfg);setServices(catalog.data as FiscalService[]);setNotes(documents.data as FiscalNote[]);setLoaded(true);
    }).catch(issue=>{if(active)setError(issue.message);});
    return ()=>{active=false;};
  },[clinic.id,canManage]);
  const ready=Boolean(configuration.profile && configuration.certificate &&
    configuration.profile.cnpj===configuration.certificate.cnpj && Date.parse(configuration.certificate.expires_at)>Date.now());
  const edit=editing==='new'?null:editing;
  async function noteAction(note:FiscalNote,download:boolean) {
    setBusy(note.id);setError('');
    try {
      if (download) {
        const result=await clinicRequest<{xml:string;key:string}>('/fiscal/xml',{clinicId:clinic.id,documentId:note.id});
        const url=URL.createObjectURL(new Blob([result.xml],{type:'application/xml'}));
        const anchor=document.createElement('a');
        anchor.href=url;anchor.download=`NFSe-${result.key}.xml`;anchor.click();
        setTimeout(()=>URL.revokeObjectURL(url),2000);
      } else {
        await clinicRequest('/fiscal/check',{clinicId:clinic.id,documentId:note.id});
        await refreshNotes();
      }
    } catch (issue) {setError((issue as Error).message);}
    finally {setBusy('');}
  }
  return <>
    <Heading title="Serviços" description="Cadastre serviços e acompanhe as notas fiscais emitidas pela SEFIN Nacional.">
      {canManage && supabase && <div className="toolbar-group">
        <Button onClick={()=>setEditing('new')} disabled={!loaded}><Plus size={16}/>Novo serviço</Button>
        <Button variant="default" onClick={()=>setIssuing(true)} disabled={!ready||!services.length}><FileCheck2 size={16}/>Emitir NFS-e</Button>
      </div>}
    </Heading>
    {!canManage || !supabase ? <p className="empty">A emissão fiscal está disponível para administradores e gestores.</p> : <>
      {loaded && !ready && <p className="notice">Para emitir, cadastre os dados fiscais e o certificado A1 válido em <a href="#settings">Configurações</a>.</p>}
      <section className="card record-panel fiscal-list">
        <h2>Catálogo de serviços</h2>
        {services.length ? <div className="fiscal-table-wrap"><table><thead><tr><th>Serviço</th><th>Código nacional</th><th>Valor</th><th>Ação</th></tr></thead>
          <tbody>{services.map(service=><tr key={service.id}><td>{service.name}</td><td>{service.national_code}</td><td>{money.format(service.default_price)}</td><td><Button onClick={()=>setEditing(service)}>Editar</Button></td></tr>)}</tbody>
        </table></div> : <p>{loaded?'Nenhum serviço cadastrado.':'Carregando serviços…'}</p>}
      </section>
      <section className="card record-panel fiscal-list">
        <h2>Notas fiscais</h2>
        {notes.length ? <div className="fiscal-table-wrap"><table><thead><tr><th>Tomador</th><th>Ambiente</th><th>Valor</th><th>Situação</th><th>Ação</th></tr></thead>
          <tbody>{notes.map(note=><tr key={note.id}>
            <td><strong>{note.recipient_name}</strong><small>{brazilDate.format(new Date(note.created_at))}</small></td>
            <td>{note.environment==='producao'?'Produção':'Homologação'}</td><td>{money.format(note.total)}</td>
            <td><strong>{statusLabel[note.status]}</strong><small>{note.access_key??note.dps_id}</small>{note.response_detail&&<small>{note.response_detail}</small>}</td>
            <td><Button disabled={Boolean(busy)} onClick={()=>void noteAction(note,note.status==='authorized')}>{note.status==='authorized'?'Baixar XML':'Consultar'}</Button></td>
          </tr>)}</tbody>
        </table></div> : <p>{loaded?'Nenhuma nota registrada.':'Carregando notas…'}</p>}
      </section>
    </>}
    {error&&<p className="notice" role="alert">{error}</p>}
    {editing&&<Modal title={edit?'Editar serviço':'Novo serviço'} close={()=>setEditing(null)} onSave={async values=>{
      const price=decimal(field(values,'price'));
      if (!/^\d{1,10}(\.\d{1,2})?$/.test(price)||Number(price)<=0) throw new Error('Informe o preço do serviço.');
      const row={clinic_id:clinic.id,name:field(values,'name'),description:field(values,'description'),national_code:field(values,'national_code'),
        municipal_code:field(values,'municipal_code'),nbs_code:field(values,'nbs_code'),default_price:Number(price)};
      const query=supabase!.from('fiscal_services');
      const response=await (edit ? query.update(row).eq('clinic_id',clinic.id).eq('id',edit.id):query.insert(row)).select('*').single();
      if (response.error) throw new Error(response.error.message);
      const saved=response.data as FiscalService;
      setServices(current=>[...current.filter(item=>item.id!==saved.id),saved].sort((a,b)=>a.name.localeCompare(b.name)));
    }}>
      <div className="form-grid">
        <label className="wide">Nome do serviço<input name="name" required minLength={2} maxLength={120} defaultValue={edit?.name}/></label>
        <label className="wide">Descrição para a NFS-e<textarea name="description" required rows={3} minLength={3} maxLength={2000} defaultValue={edit?.description}/></label>
        <label>Código de tributação nacional<input name="national_code" inputMode="numeric" pattern="[0-9]{6}" required defaultValue={edit?.national_code}/></label>
        <label>Código municipal, quando aplicável<input name="municipal_code" inputMode="numeric" pattern="[0-9]{3}" defaultValue={edit?.municipal_code}/></label>
        <label>NBS, quando aplicável<input name="nbs_code" inputMode="numeric" pattern="[0-9]{9}" defaultValue={edit?.nbs_code}/></label>
        <label>Valor padrão (R$)<input name="price" inputMode="decimal" required defaultValue={edit?.default_price}/></label>
      </div>
    </Modal>}
    {issuing&&configuration.profile&&<IssueForm clinicId={clinic.id} profile={configuration.profile} services={services} close={()=>setIssuing(false)} done={refreshNotes}/>}
  </>;
}

function IssueForm({clinicId,profile,services,close,done}:{
  clinicId:string;profile:Profile;services:FiscalService[];close:()=>void;done:()=>Promise<void>;
}) {
  const [serviceId,setServiceId]=useState(services[0].id);
  const [environment,setEnvironment]=useState<'homologacao'|'producao'>('homologacao');
  const [taxMode,setTaxMode]=useState('omit');
  const [requestId]=useState(()=>crypto.randomUUID());
  const service=services.find(item=>item.id===serviceId)!;
  return <Modal title="Emitir NFS-e" submitLabel={environment==='producao'?'Emitir em produção':'Enviar para homologação'} close={close} onSave={async values=>{
    const amount=(name:string)=>decimal(field(values,name));
    const totalTax=taxMode==='simples'?{mode:'simples',percent:amount('tax_percent')}:
      taxMode==='amount'?{mode:'amount',federal:amount('tax_federal'),state:amount('tax_state'),municipal:amount('tax_municipal')}:{mode:'omit'};
    await clinicRequest('/fiscal/issue',{clinicId,requestId,environment,confirmProduction:values.has('confirmProduction'),
      input:{serviceId,competency:field(values,'competency'),municipality:field(values,'place'),recipientName:field(values,'recipient'),
        recipientTaxId:onlyDigits(field(values,'tax_id')),description:field(values,'description'),amount:amount('amount'),
        retention:field(values,'retention'),issRate:amount('iss_rate'),totalTax}});
    await done();
  }}>
    <p>Operação nacional tributável sem regime especial. Use os códigos e tributos indicados para a clínica.</p>
    <div className="form-grid">
      <label>Ambiente<select value={environment} onChange={event=>setEnvironment(event.target.value as typeof environment)}>
        <option value="homologacao">Homologação</option><option value="producao">Produção</option>
      </select></label>
      <label>Serviço<select value={serviceId} onChange={event=>setServiceId(event.target.value)}>
        {services.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      <label>Nome ou razão social do tomador<input name="recipient" required minLength={2} maxLength={150}/></label>
      <label>CPF ou CNPJ do tomador<input name="tax_id" inputMode="numeric" required maxLength={18}/></label>
      <label>Competência<input name="competency" type="date" defaultValue={new Intl.DateTimeFormat('en-CA',{dateStyle:'short',timeZone:'America/Sao_Paulo'}).format(new Date())} required/></label>
      <label>Município da prestação (IBGE)<input name="place" inputMode="numeric" required pattern="[0-9]{7}" defaultValue={profile.municipality}/></label>
      <label className="wide">Descrição<textarea key={service.id} name="description" rows={3} minLength={3} maxLength={2000} defaultValue={service.description} required/></label>
      <label>Valor (R$)<input key={service.id} name="amount" inputMode="decimal" defaultValue={service.default_price} required/></label>
      <label>Retenção do ISS<select name="retention" required defaultValue=""><option value="">Selecione</option><option value="1">Sem retenção</option><option value="2">Retido pelo tomador</option></select></label>
      <label>Alíquota do ISS (%), quando aplicável<input name="iss_rate" inputMode="decimal"/></label>
      <label>Estimativa dos tributos<select value={taxMode} onChange={event=>setTaxMode(event.target.value)}>
        <option value="omit">Sem informação de estimativa</option><option value="amount">Valores estimados em reais</option>
        {profile.tax_regime==='simples'&&<option value="simples">Percentual do Simples</option>}
      </select></label>
      {taxMode==='simples'&&<label>Percentual do Simples<input name="tax_percent" required inputMode="decimal"/></label>}
      {taxMode==='amount'&&<>{['federal','estadual','municipal'].map((label,index)=><label key={label}>Tributo {label} (R$)
        <input name={['tax_federal','tax_state','tax_municipal'][index]} required inputMode="decimal"/>
      </label>)}</>}
      {environment==='producao'&&<label className="wide check"><input name="confirmProduction" type="checkbox" required/>Revisei os dados e confirmo a emissão oficial em produção.</label>}
    </div>
  </Modal>;
}
