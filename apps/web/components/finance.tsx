'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { AlertCircle, Banknote, CalendarCheck, ChevronLeft, ChevronRight, CirclePlus, Settings2, WalletCards } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { money, type Clinic, type Data } from '@/lib/model';
import { supabase } from '@/lib/supabase';
import { field, Heading, Modal } from './forms';
import { FinanceCatalog } from './records';
import type { Write } from './workspace';

type Filter = 'open'|'overdue'|'paid'|'all';
type Tab = 'receivables'|'cash'|'catalog';
type Mutation = 'charge'|'payment'|'refund'|'expense'|'close'|'cancel';
type Installment = {
  id:string; charge_id:string; installment:number; parts:number; title:string; patient_name:string;
  due_on:string; amount_cents:number; paid_cents:number; charge_paid_cents:number; gross_cents:number; discount_cents:number; cancelled_at:string|null;
};
type Movement = {
  id:string; kind:'payment'|'refund'|'expense'; method:string; amount_cents:number; refundable_cents:number;
  operator_name:string; description:string; charge_title:string|null; patient_name:string|null;
};
type Summary = {
  today:string; open_cents:number; overdue_cents:number; received_cents:number; refund_cents:number;
  expense_cents:number; net_cents:number; methods:{method:string;net:number}[];
  closing:{ counted_cents:number; difference_cents:number; notes:string; operator_name:string }|null;
};
type Dialog = {kind:'preferences'} | {kind:'charge'|'expense'|'close'} |
  {kind:'payment'|'cancel';item:Installment} | {kind:'refund';item:Movement};

const pageSize=20;
const paymentMethods = {
  pix:'Pix',cash:'Dinheiro',credit_card:'Cartão de crédito',debit_card:'Cartão de débito',
  transfer:'Transferência',boleto:'Boleto',other:'Outro',
};
const movementLabels={payment:'Pagamento',refund:'Estorno',expense:'Despesa'};
const decimalAmount = new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2,useGrouping:false});
const brl = (cents:number) => money.format(cents/100);
const asInput = (cents:number) => decimalAmount.format(cents/100);
const dateLabel = (value:string) => value.split('-').reverse().join('/');
const appointmentTime = (value:string,timezone:string) => new Intl.DateTimeFormat('pt-BR',{
  dateStyle:'short',timeStyle:'short',timeZone:timezone,
}).format(new Date(value));

function toCents(input:string, allowNegative=false) {
  const source=input.trim();
  const grouped=/^-?\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(source);
  const ungrouped=grouped ? source.replaceAll('.','') : source;
  const formatted=ungrouped.replace(',','.');
  if (!/^-?\d{1,10}(\.\d{1,2})?$/.test(formatted) || (!allowNegative && formatted.startsWith('-')))
    throw new Error('Informe um valor em reais com até duas casas decimais.');
  const [whole, cents=''] = formatted.replace(/^-/,'').split('.');
  return (Number(whole)*100+Number(cents.padEnd(2,'0')))*(formatted.startsWith('-')?-1:1);
}
const methodLabel=(method:string)=> paymentMethods[method as keyof typeof paymentMethods] ?? method;

async function rpc<T>(name:string,args:Record<string,unknown>) {
  if (!supabase) throw new Error('Conecte o Supabase para usar o financeiro.');
  const result=await supabase.rpc(name,args);
  if (result.error) throw new Error(result.error.message);
  return result.data as T;
}

export function FinanceWorkspace({clinic,data,write,canManage,canWrite}:{
  clinic:Clinic;data:Data;write:Write;canManage:boolean;canWrite:boolean;
}) {
  const timezone=clinic.settings.timezone || 'America/Sao_Paulo';
  const [tab,setTab]=useState<Tab>(canWrite&&supabase?'receivables':'catalog');
  const [filter,setFilter]=useState<Filter>('open');
  const [search,setSearch]=useState('');
  const [receivablesPage,setReceivablesPage]=useState(0);
  const [cashPage,setCashPage]=useState(0);
  const [day,setDay]=useState(()=>new Intl.DateTimeFormat('en-CA',{dateStyle:'short',timeZone:timezone}).format(new Date()));
  const [dialog,setDialog]=useState<Dialog|null>(null);
  const [summary,setSummary]=useState<Summary|null>(null);
  const [installments,setInstallments]=useState<Installment[]>([]);
  const [movements,setMovements]=useState<Movement[]>([]);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [version,setVersion]=useState(0);

  useEffect(()=>{
    if (!supabase||!canWrite) return;
    let timer:ReturnType<typeof setTimeout>;
    const reload=()=>{clearTimeout(timer);timer=setTimeout(()=>setVersion(x=>x+1),140);};
    const channel=supabase.channel('finance:'+clinic.id);
    for (const table of ['finance_installments','finance_movements','finance_closings','finance_charges'])
      channel.on('postgres_changes',{event:'*',schema:'public',table,filter:'clinic_id=eq.'+clinic.id},reload);
    channel.subscribe();
    return ()=>{clearTimeout(timer);void supabase?.removeChannel(channel);};
  },[clinic.id,canWrite]);

  useEffect(()=>{
    if (!supabase||!canWrite||tab==='catalog') return;
    let current=true;
    setPending(true);
    setError('');
    const timer=setTimeout(()=>{
      const overview=rpc<Summary>('finance_summary',{p_clinic:clinic.id,p_day:day});
      const list=tab==='receivables'
        ? rpc<Installment[]>('finance_list_installments',{p_clinic:clinic.id,p_filter:filter,p_search:search.trim(),p_offset:receivablesPage*pageSize})
        : rpc<Movement[]>('finance_day_movements',{p_clinic:clinic.id,p_day:day,p_offset:cashPage*pageSize});
      void Promise.all([overview,list]).then(([totals,rows])=>{
        if (!current) return;
        setSummary(totals);
        if (tab==='receivables') setInstallments(rows as Installment[]);
        else setMovements(rows as Movement[]);
      }).catch(issue=>{if(current)setError(issue.message);}).finally(()=>{if(current)setPending(false);});
    },search&&tab==='receivables'?160:0);
    return ()=>{current=false;clearTimeout(timer);};
  },[clinic.id,day,filter,search,receivablesPage,cashPage,tab,version,canWrite]);

  async function mutate(operation:Mutation,requestId:string,body:object) {
    await rpc('finance_mutate',{p_clinic:clinic.id,p_operation:operation,p_request:requestId,p_data:body});
    setVersion(x=>x+1);
  }
  const today=summary?.today??day;
  return <>
    <Heading title="CRM & Financeiro" description="Acompanhe recebimentos, parcelas em aberto e o caixa da clínica.">
      {canWrite&&supabase&&<div className="toolbar-group">
        {canManage&&<Button onClick={()=>setDialog({kind:'preferences'})}><Settings2 size={16}/>Regras de cobrança</Button>}
        <Button variant="default" onClick={()=>setDialog({kind:'charge'})}><CirclePlus size={16}/>Nova cobrança</Button>
      </div>}
    </Heading>
    <nav className="finance-tabs" aria-label="Seções financeiras">
      {canWrite&&supabase&&<>
        <Button aria-current={tab==='receivables'?'page':undefined} variant={tab==='receivables'?'default':'outline'} onClick={()=>setTab('receivables')}>Contas a receber</Button>
        <Button aria-current={tab==='cash'?'page':undefined} variant={tab==='cash'?'default':'outline'} onClick={()=>setTab('cash')}>Caixa diário</Button>
      </>}
      <Button aria-current={tab==='catalog'?'page':undefined} variant={tab==='catalog'?'default':'outline'} onClick={()=>setTab('catalog')}>Agenda e valores</Button>
    </nav>
    {tab==='catalog'&&<FinanceCatalog data={data} write={write} canManage={canManage}/>}
    {error&&tab!=='catalog'&&<p className="notice" role="alert">{error}</p>}
    {tab==='receivables'&&<>
      <div className="finance-kpis">
        <Kpi label="A receber" amount={summary?.open_cents}><WalletCards size={20}/></Kpi>
        <Kpi label="Vencido" amount={summary?.overdue_cents}><AlertCircle size={20}/></Kpi>
        <Kpi label={day===today?'Recebido hoje':`Recebido em ${dateLabel(day)}`} amount={summary?.received_cents}><Banknote size={20}/></Kpi>
      </div>
      <section className="card record-panel finance-panel" aria-busy={pending}>
        <div className="finance-panel-header">
          <h2>Parcelas</h2>
          <div className="toolbar-group">
            <input aria-label="Buscar cobrança" placeholder="Paciente ou cobrança" value={search} onChange={event=>{setSearch(event.target.value);setReceivablesPage(0);}}/>
            <select aria-label="Situação da cobrança" value={filter} onChange={event=>{setFilter(event.target.value as Filter);setReceivablesPage(0);}}>
              <option value="open">Em aberto</option><option value="overdue">Vencidas</option>
              <option value="paid">Pagas</option><option value="all">Todas</option>
            </select>
          </div>
        </div>
        {installments.length ? <div className="table-scroll"><table><thead><tr>
          <th>Cobrança</th><th>Vencimento</th><th>Valor</th><th>Saldo</th><th>Situação</th><th>Ações</th>
        </tr></thead><tbody>{installments.slice(0,pageSize).map(row=>{
          const balance=row.amount_cents-row.paid_cents;
          const overdue=!row.cancelled_at&&balance>0&&row.due_on<today;
          const state=row.cancelled_at?'Cancelada':balance===0?'Paga':overdue?'Vencida':row.paid_cents>0?'Parcial':'Em aberto';
          return <tr key={row.id}>
            <td><strong>{row.patient_name}</strong><small>{row.title} · {row.installment}/{row.parts}</small>
              {row.discount_cents>0&&<small>Desconto na cobrança {brl(row.discount_cents)}</small>}</td>
            <td>{dateLabel(row.due_on)}</td><td>{brl(row.amount_cents)}</td><td>{row.cancelled_at?'—':brl(balance)}</td>
            <td><span className={`tag ${overdue?'status-cancelled':state==='Paga'?'status-confirmed':''}`}>{state}</span></td>
            <td><div className="toolbar-group">
              {balance>0&&!row.cancelled_at&&<Button onClick={()=>setDialog({kind:'payment',item:row})}>Registrar pagamento</Button>}
              {canManage&&!row.cancelled_at&&row.charge_paid_cents===0&&<Button variant="outline" onClick={()=>setDialog({kind:'cancel',item:row})}>Cancelar</Button>}
            </div></td>
          </tr>;
        })}</tbody></table></div> : <p className="empty">{pending?'Carregando cobranças…':'Nenhuma parcela neste filtro.'}</p>}
        <Pagination page={receivablesPage} more={installments.length>pageSize} pending={pending} change={setReceivablesPage}/>
      </section>
    </>}
    {tab==='cash'&&<>
      <div className="finance-kpis">
        <Kpi label="Recebimentos" amount={summary?.received_cents}><Banknote size={20}/></Kpi>
        <Kpi label="Despesas e estornos" amount={summary ? summary.expense_cents+summary.refund_cents:undefined}><WalletCards size={20}/></Kpi>
        <Kpi label="Saldo registrado" amount={summary?.net_cents}><CalendarCheck size={20}/></Kpi>
      </div>
      <section className="card record-panel finance-panel" aria-busy={pending}>
        <div className="finance-panel-header">
          <h2>Movimentos do dia</h2>
          <div className="toolbar-group">
            <input aria-label="Data do caixa" type="date" required max={today} value={day} onChange={event=>{
              if (event.target.value) {setDay(event.target.value);setCashPage(0);}
            }}/>
            {canManage&&<Button onClick={()=>setDialog({kind:'expense'})} disabled={pending||Boolean(summary?.closing)}>Registrar despesa</Button>}
            {canManage&&<Button variant="default" onClick={()=>setDialog({kind:'close'})} disabled={pending||!summary||Boolean(summary.closing)}>Fechar caixa</Button>}
          </div>
        </div>
        {summary?.closing && <p className="finance-closing">
          <CalendarCheck size={17}/> Caixa fechado por {summary.closing.operator_name}. Conferido {brl(summary.closing.counted_cents)}. Diferença {brl(summary.closing.difference_cents)}.
          {summary.closing.notes&&<span>{summary.closing.notes}</span>}
        </p>}
        {Boolean(summary?.methods.length)&&<ul className="finance-methods">
          {summary!.methods.map(row=><li key={row.method}><span>{methodLabel(row.method)}</span><strong>{brl(row.net)}</strong></li>)}
        </ul>}
        {movements.length ? <div className="table-scroll"><table><thead><tr>
          <th>Movimento</th><th>Meio</th><th>Valor</th><th>Registrado por</th><th>Ações</th>
        </tr></thead><tbody>{movements.slice(0,pageSize).map(row=><tr key={row.id}>
          <td><strong>{movementLabels[row.kind]}</strong><small>{row.patient_name||row.description}</small>
            {row.charge_title&&<small>{row.charge_title}</small>}</td>
          <td>{methodLabel(row.method)}</td><td>{brl(row.kind==='payment'?row.amount_cents:-row.amount_cents)}</td><td>{row.operator_name}</td>
          <td>{canManage&&row.kind==='payment'&&row.refundable_cents>0&&<Button onClick={()=>setDialog({kind:'refund',item:row})}>Registrar estorno</Button>}</td>
        </tr>)}</tbody></table></div> : <p className="empty">{pending?'Carregando caixa…':'Nenhum movimento nesta data.'}</p>}
        <Pagination page={cashPage} more={movements.length>pageSize} pending={pending} change={setCashPage}/>
      </section>
    </>}
    {dialog?.kind==='preferences'&&<Modal title="Regras de cobrança" close={()=>setDialog(null)} onSave={async fields=>{
      await write('clinics','update',{settings:{finance_auto_charge:fields.has('automatic')}});
    }}>
      <label className="check"><input type="checkbox" name="automatic" defaultChecked={clinic.settings.finance_auto_charge}/>
        Gerar cobrança ao concluir atendimento particular
      </label>
      <p className="muted">Novos atendimentos elegíveis geram uma parcela pelo valor da agenda, com vencimento no dia da conclusão.</p>
    </Modal>}
    {dialog&&dialog.kind!=='preferences'&&<FinanceForm dialog={dialog} data={data} timezone={timezone} day={day} today={today}
      expected={summary?.net_cents??0} submit={mutate} close={()=>setDialog(null)}/>}
  </>;
}

function Kpi({label,amount,children}:{label:string;amount?:number;children:ReactNode}) {
  return <article className="card finance-kpi"><span className="tile-icon blue">{children}</span>
    <div><span>{label}</span><strong>{amount===undefined?'—':brl(amount)}</strong></div>
  </article>;
}
function Pagination({page,more,pending,change}:{page:number;more:boolean;pending:boolean;change:(page:number)=>void}) {
  if (!page&&!more) return null;
  return <div className="finance-pagination">
    <Button aria-label="Página anterior" disabled={!page||pending} onClick={()=>change(page-1)}><ChevronLeft size={16}/></Button>
    <span>Página {page+1}</span>
    <Button aria-label="Próxima página" disabled={!more||pending} onClick={()=>change(page+1)}><ChevronRight size={16}/></Button>
  </div>;
}

function FinanceForm({dialog,data,timezone,day,today,expected,submit,close}:{
  dialog:Exclude<Dialog,{kind:'preferences'}>;data:Data;timezone:string;day:string;today:string;expected:number;
  submit:(operation:Mutation,requestId:string,payload:object)=>Promise<void>;close:()=>void;
}) {
  const [requestId]=useState(()=>crypto.randomUUID());
  const [appointmentId,setAppointmentId]=useState('');
  const appointments=dialog.kind==='charge'?data.appointments.filter(row=>
    ['scheduled','confirmed','completed'].includes(row.status)&&row.payment_status!=='paid'
  ).slice().sort((a,b)=>b.start_time.localeCompare(a.start_time)):[];
  const patientNames=new Map(data.patients.map(row=>[row.id,row.full_name]));
  const appointment=appointments.find(row=>row.id===appointmentId);
  const tag=data.appointment_tags.find(row=>row.id===appointment?.tag_id);
  const isCash=dialog.kind==='payment'||dialog.kind==='expense';
  const titles={charge:'Nova cobrança',payment:'Registrar pagamento',refund:'Registrar estorno',expense:'Registrar despesa',close:'Fechar caixa',cancel:'Cancelar cobrança'};
  return <Modal title={titles[dialog.kind]} submitLabel={titles[dialog.kind]} close={close} onSave={async fields=>{
    const desc=field(fields,'description');
    const amount=dialog.kind==='cancel'?null:toCents(field(fields,'amount'),dialog.kind==='close');
    const common={description:desc,amount,day:field(fields,'day')||today,method:field(fields,'method')||null};
    switch(dialog.kind){
      case 'charge':
        await submit('charge',requestId,{...common,patient_id:field(fields,'patient_id'),appointment_id:appointmentId,
          due_on:field(fields,'due_on'),parts:Number(field(fields,'parts')),discount:toCents(field(fields,'discount')||'0')});break;
      case 'payment':await submit('payment',requestId,{...common,installment_id:dialog.item.id});break;
      case 'refund':await submit('refund',requestId,{...common,payment_id:dialog.item.id});break;
      case 'cancel':await submit('cancel',requestId,{...common,charge_id:dialog.item.charge_id});break;
      default:await submit(dialog.kind,requestId,common);
    }
  }}>
    <div className="form-grid">
      {dialog.kind==='charge'&&<>
        <label className="wide">Atendimento vinculado<select value={appointmentId} onChange={event=>setAppointmentId(event.target.value)}>
          <option value="">Cobrança avulsa</option>
          {appointments.map(row=><option key={row.id} value={row.id}>{patientNames.get(row.patient_id)||'Paciente'} · {appointmentTime(row.start_time,timezone)}</option>)}
        </select></label>
        {!appointment&&<label className="wide">Paciente<select name="patient_id" required defaultValue="">
          <option value="" disabled>Selecione um paciente</option>
          {data.patients.map(row=><option key={row.id} value={row.id}>{row.full_name}</option>)}
        </select></label>}
        <label className="wide">Descrição<input key={appointmentId} name="description" required minLength={2} maxLength={200} defaultValue={tag?.name??''}/></label>
        <label>Desconto (R$)<input name="discount" inputMode="decimal" defaultValue="0,00"/></label>
        <label>Parcelas<input name="parts" type="number" min="1" max="24" step="1" defaultValue="1" required/></label>
        <label>Primeiro vencimento<input name="due_on" type="date" defaultValue={today} required/></label>
      </>}
      {dialog.kind==='payment'&&<p className="wide muted">{dialog.item.patient_name} · {dialog.item.title}. Saldo {brl(dialog.item.amount_cents-dialog.item.paid_cents)}.</p>}
      {dialog.kind==='refund'&&<p className="wide muted">Valor disponível para estorno {brl(dialog.item.refundable_cents)}. O lançamento reabre o saldo da parcela.</p>}
      {dialog.kind==='close'&&<p className="wide muted">Saldo registrado em {dateLabel(day)} {brl(expected)}. O fechamento bloqueia novos lançamentos nesta data.</p>}
      {dialog.kind==='cancel'&&<p className="wide muted">Serão canceladas todas as parcelas da cobrança de {dialog.item.patient_name}.</p>}
      {dialog.kind!=='cancel'&&<label>{dialog.kind==='close'?'Valor conferido (R$)':'Valor (R$)'}
        <input key={appointmentId} name="amount" required inputMode="decimal" defaultValue={
          dialog.kind==='payment'?asInput(dialog.item.amount_cents-dialog.item.paid_cents):
          dialog.kind==='refund'?asInput(dialog.item.refundable_cents):
          dialog.kind==='close'?asInput(expected):appointment?asInput(Math.round(appointment.price*100)):undefined
        }/></label>}
      {isCash&&<label>Meio de pagamento<select name="method" required defaultValue=""><option value="" disabled>Selecione</option>
        {Object.entries(paymentMethods).map(([key,label])=><option key={key} value={key}>{label}</option>)}
      </select></label>}
      {dialog.kind==='close'&&<input type="hidden" name="day" value={day}/>}
      {['payment','refund','expense'].includes(dialog.kind)&&<label>Data do movimento<input name="day" type="date" defaultValue={dialog.kind==='expense'?day:today} max={today} required/></label>}
      {dialog.kind!=='charge'&&<label className="wide">{dialog.kind==='close'?'Justificativa da diferença':dialog.kind==='payment'?'Observação':'Motivo ou descrição'}
        <textarea rows={2} name="description" maxLength={250} required={['refund','cancel','expense'].includes(dialog.kind)}/>
      </label>}
    </div>
  </Modal>;
}
