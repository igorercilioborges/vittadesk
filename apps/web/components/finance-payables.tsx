'use client';

import { useEffect, useState } from 'react';
import { AlertCircle, CirclePlus, WalletCards } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  asInput, brl, dateLabel, financeRpc, pageSize, paymentMethods, toCents, type FinanceFilter,
} from '@/lib/finance';
import { field, Modal } from './forms';
import { Kpi, Pagination } from './finance-ui';

type Payable = {
  id: string;
  supplier: string;
  title: string;
  due_on: string;
  amount_cents: number;
  paid_cents: number;
  cancelled_at: string | null;
};

type PayablesPage = {
  today: string;
  open_cents: number;
  overdue_cents: number;
  items: Payable[];
};

type PayableDialog = { kind: 'create' } | { kind: 'pay' | 'cancel'; item: Payable };

export function Payables({ clinicId, canManage, today, version, onChange }: {
  clinicId: string;
  canManage: boolean;
  today: string;
  version: number;
  onChange: () => void;
}) {
  const [filter, setFilter] = useState<FinanceFilter>('open');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [result, setResult] = useState<PayablesPage | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [dialog, setDialog] = useState<PayableDialog | null>(null);

  useEffect(() => {
    let active = true;
    setPending(true);
    setError('');
    const timer = setTimeout(() => {
      void financeRpc<PayablesPage>('finance_payables_page', {
        p_clinic: clinicId, p_filter: filter, p_search: search.trim(), p_offset: page * pageSize,
      }).then(data => {
        if (active) setResult(data);
      }).catch(issue => {
        if (active) setError(issue.message);
      }).finally(() => {
        if (active) setPending(false);
      });
    }, search ? 160 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [clinicId, filter, search, page, version]);

  const localToday = result?.today ?? today;
  const items = result?.items ?? [];
  return <>
    <div className="finance-kpis">
      <Kpi label="A pagar" amount={result?.open_cents}><WalletCards size={20}/></Kpi>
      <Kpi label="Vencido" amount={result?.overdue_cents}><AlertCircle size={20}/></Kpi>
    </div>
    {error && <p className="notice" role="alert">{error}</p>}
    {notice && <p className="finance-closing" role="status">{notice}</p>}
    <section className="card record-panel finance-panel" aria-busy={pending}>
      <div className="finance-panel-header">
        <h2>Contas a pagar</h2>
        <div className="toolbar-group">
          <input aria-label="Buscar conta a pagar" placeholder="Fornecedor ou descrição" value={search}
            onChange={event => { setSearch(event.target.value); setPage(0); }}/>
          <select aria-label="Situação da conta a pagar" value={filter}
            onChange={event => { setFilter(event.target.value as FinanceFilter); setPage(0); }}>
            <option value="open">Em aberto</option>
            <option value="overdue">Vencidas</option>
            <option value="paid">Pagas</option>
            <option value="all">Todas</option>
          </select>
          {canManage && <Button variant="default" onClick={() => setDialog({ kind: 'create' })}>
            <CirclePlus size={16}/>Nova conta a pagar
          </Button>}
        </div>
      </div>
      {items.length ? <div className="table-scroll"><table>
        <thead><tr><th>Conta</th><th>Vencimento</th><th>Valor</th><th>Saldo</th><th>Situação</th>{canManage && <th>Ações</th>}</tr></thead>
        <tbody>{items.slice(0, pageSize).map(item => {
          const open = item.amount_cents - item.paid_cents;
          const overdue = open > 0 && item.due_on < localToday;
          const state = item.cancelled_at ? 'Cancelada' : open === 0 ? 'Paga' : item.paid_cents ? 'Parcial' : 'Em aberto';
          const status = item.cancelled_at || overdue ? 'status-cancelled' : open === 0 ? 'status-confirmed' : '';
          return <tr key={item.id}>
            <td><strong>{item.supplier}</strong><small>{item.title}</small></td>
            <td>{dateLabel(item.due_on)}</td>
            <td>{brl(item.amount_cents)}</td>
            <td>{item.cancelled_at ? '—' : brl(open)}</td>
            <td><span className={`tag ${status}`}>{overdue && !item.cancelled_at ? `${state} · Vencida` : state}</span></td>
            {canManage && <td><div className="toolbar-group">
              {open > 0 && !item.cancelled_at && <Button disabled={pending} onClick={() => setDialog({ kind: 'pay', item })}>
                Registrar pagamento
              </Button>}
              {!item.paid_cents && !item.cancelled_at && <Button disabled={pending} onClick={() => setDialog({ kind: 'cancel', item })}>
                Cancelar
              </Button>}
            </div></td>}
          </tr>;
        })}</tbody>
      </table></div> : <p className="empty">{pending ? 'Carregando contas…' : 'Nenhuma conta neste filtro.'}</p>}
      <Pagination page={page} more={items.length > pageSize} pending={pending} change={setPage}/>
    </section>
    {dialog && <PayableForm dialog={dialog} today={localToday} close={() => setDialog(null)}
      onSave={async (requestId, payload) => {
        await financeRpc('finance_payables_mutate', {
          p_clinic: clinicId, p_operation: `payable_${dialog.kind}`, p_request: requestId, p_data: payload,
        });
        setNotice({ create: 'Conta cadastrada.', pay: 'Pagamento registrado no caixa.', cancel: 'Conta cancelada.' }[dialog.kind]);
        setPage(0);
        if (dialog.kind === 'create') { setFilter('open'); setSearch(''); }
        onChange();
      }}/>}
  </>;
}

function PayableForm({ dialog, today, close, onSave }: {
  dialog: PayableDialog;
  today: string;
  close: () => void;
  onSave: (requestId: string, payload: object) => Promise<void>;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const editing = dialog.kind === 'create';
  const cancelling = dialog.kind === 'cancel';
  const title = { create: 'Nova conta a pagar', pay: 'Registrar pagamento da conta', cancel: 'Cancelar conta a pagar' }[dialog.kind];
  const submitLabel = { create: 'Cadastrar conta', pay: 'Registrar pagamento', cancel: 'Cancelar conta' }[dialog.kind];
  return <Modal title={title} submitLabel={submitLabel} close={close} onSave={async fields => {
    if (dialog.kind === 'create') {
      await onSave(requestId, {
        supplier: field(fields, 'supplier'), title: field(fields, 'title'),
        due_on: field(fields, 'due_on'), amount: toCents(field(fields, 'amount')),
      });
    } else if (dialog.kind === 'cancel') {
      await onSave(requestId, { payable_id: dialog.item.id, description: field(fields, 'description') });
    } else {
      await onSave(requestId, {
        payable_id: dialog.item.id, amount: toCents(field(fields, 'amount')), day: field(fields, 'day'),
        method: field(fields, 'method'), description: field(fields, 'description'),
      });
    }
  }}>
    <div className="form-grid">
      {editing ? <>
        <label className="wide">Fornecedor<input name="supplier" required minLength={2} maxLength={120}/></label>
        <label className="wide">Descrição<input name="title" required minLength={2} maxLength={200}/></label>
        <label>Vencimento<input name="due_on" type="date" required defaultValue={today}/></label>
      </> : <p className="wide muted">{dialog.item.supplier} · {dialog.item.title}. Saldo {brl(dialog.item.amount_cents - dialog.item.paid_cents)}.</p>}
      {!cancelling && <label>Valor (R$)<input name="amount" inputMode="decimal" required
        defaultValue={editing ? undefined : asInput(dialog.item.amount_cents - dialog.item.paid_cents)}/></label>}
      {dialog.kind === 'pay' && <>
        <label>Data do pagamento<input name="day" type="date" required max={today} defaultValue={today}/></label>
        <label>Meio de pagamento<select name="method" required defaultValue="">
          <option value="" disabled>Selecione</option>
          {Object.entries(paymentMethods).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
      </>}
      {!editing && <label className="wide">{cancelling ? 'Motivo do cancelamento' : 'Observação'}
        <textarea name="description" required={cancelling} minLength={cancelling ? 3 : undefined} maxLength={250} rows={2}/>
      </label>}
    </div>
  </Modal>;
}

type ForecastGroup = {
  total_cents: number;
  open_cents: number;
  items: { id: string; title: string; name: string; amount_cents: number; paid_cents: number }[];
};

export function CashForecast({ clinicId, day, version }: { clinicId: string; day: string; version: number }) {
  const [receivablesPage, setReceivablesPage] = useState(0);
  const [payablesPage, setPayablesPage] = useState(0);
  const [data, setData] = useState<{ receivables: ForecastGroup; payables: ForecastGroup } | null>(null);
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setPending(true);
    setError('');
    void financeRpc<typeof data>('finance_day_plan', {
      p_clinic: clinicId, p_day: day,
      p_receivables_offset: receivablesPage * pageSize, p_payables_offset: payablesPage * pageSize,
    }).then(plan => {
      if (active) setData(plan);
    }).catch(issue => {
      if (active) setError(issue.message);
    }).finally(() => {
      if (active) setPending(false);
    });
    return () => { active = false; };
  }, [clinicId, day, version, receivablesPage, payablesPage]);

  return <section className="finance-forecast" aria-label="Previsão por vencimento" aria-busy={pending}>
    <h2>Previsão por vencimento</h2>
    <p className="muted">Contas que vencem em {dateLabel(day)} e seus saldos em aberto.</p>
    {error && <p className="notice" role="alert">{error}</p>}
    <div className="finance-forecast-grid">
      <ForecastCard title="Previsto a receber" nameLabel="Paciente" group={data?.receivables}
        pending={pending} page={receivablesPage} changePage={setReceivablesPage}/>
      <ForecastCard title="Previsto a pagar" nameLabel="Fornecedor" group={data?.payables}
        pending={pending} page={payablesPage} changePage={setPayablesPage}/>
    </div>
  </section>;
}

function ForecastCard({ title, nameLabel, group, pending, page, changePage }: {
  title: string;
  nameLabel: string;
  group?: ForecastGroup;
  pending: boolean;
  page: number;
  changePage: (page: number) => void;
}) {
  return <section className="card record-panel finance-panel" aria-label={title}>
    <div className="finance-forecast-header">
      <div><h3>{title}</h3><strong>{group ? brl(group.total_cents) : '—'}</strong></div>
      <div><span className="muted">Em aberto</span><strong>{group ? brl(group.open_cents) : '—'}</strong></div>
    </div>
    {group?.items.length ? <div className="table-scroll"><table>
      <thead><tr><th>{nameLabel}</th><th>Valor</th><th>Saldo</th></tr></thead>
      <tbody>{group.items.slice(0, pageSize).map(item => <tr key={item.id}>
        <td><strong>{item.name}</strong><small>{item.title}</small></td>
        <td>{brl(item.amount_cents)}</td><td>{brl(item.amount_cents - item.paid_cents)}</td>
      </tr>)}</tbody>
    </table></div> : <p className="empty">{pending ? 'Carregando previsão…' : 'Nenhum vencimento nesta data.'}</p>}
    <Pagination page={page} more={(group?.items.length ?? 0) > pageSize} pending={pending} change={changePage}/>
  </section>;
}
