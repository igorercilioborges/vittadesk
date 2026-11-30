create table public.finance_payables (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  supplier text not null check (length(trim(supplier)) between 2 and 120),
  title text not null check (length(trim(title)) between 2 and 200),
  due_on date not null check (isfinite(due_on)),
  amount_cents bigint not null check (amount_cents between 1 and 999999999999),
  paid_cents bigint not null default 0 check (paid_cents between 0 and amount_cents),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancellation_reason text check (length(trim(cancellation_reason)) between 3 and 250),
  unique (clinic_id,id),
  check (
    (cancelled_at is null and cancelled_by is null and cancellation_reason is null)
    or (cancelled_at is not null and cancelled_by is not null and cancellation_reason is not null and paid_cents=0)
  )
);

create index finance_payables_by_date on public.finance_payables(clinic_id,due_on,id);

alter table public.finance_payables enable row level security;
revoke all on public.finance_payables from public,anon,authenticated;
grant select on public.finance_payables to authenticated;
create policy finance_staff_read on public.finance_payables for select to authenticated
  using (private.is_member(clinic_id,'{admin,manager,receptionist}'));

alter table public.finance_movements
  add column payable_id uuid,
  add constraint finance_movements_payable_fkey foreign key (clinic_id,payable_id)
    references public.finance_payables(clinic_id,id),
  add constraint finance_movements_payable_expense check (payable_id is null or kind='expense');
create index finance_movements_by_payable on public.finance_movements(clinic_id,payable_id) where payable_id is not null;

create function private.finance_payables_mutate(p_clinic uuid,p_operation text,p_request uuid,p_data jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  operator text;
  result_id uuid;
  previous_op text;
  payable public.finance_payables%rowtype;
  description text := trim(coalesce(p_data->>'description',''));
  supplier text := trim(coalesce(p_data->>'supplier',''));
  title text := trim(coalesce(p_data->>'title',''));
  amount bigint;
  due date;
  day date;
  today date;
  method text;
begin
  select m.name into operator from public.clinic_members m
    where m.clinic_id=p_clinic and m.user_id=actor and m.role in ('admin','manager');
  if not found then
    raise exception 'Esta operação requer um gestor ou administrador da clínica.' using errcode='42501';
  end if;
  if p_operation is null or p_operation not in ('payable_create','payable_pay','payable_cancel') or p_request is null then
    raise exception 'Operação financeira inválida.';
  end if;

  perform private.finance_lock(p_clinic);
  select f.result_id,f.operation into result_id,previous_op from private.finance_requests f
    where f.clinic_id=p_clinic and f.request_id=p_request;
  if found then
    if previous_op<>p_operation then raise exception 'Identificador já utilizado em outra operação.'; end if;
    return result_id;
  end if;
  amount := nullif(p_data->>'amount','')::bigint;

  if p_operation='payable_create' then
    due := (p_data->>'due_on')::date;
    if length(supplier) not between 2 and 120 or length(title) not between 2 and 200 then
      raise exception 'Informe o fornecedor e a descrição da conta.';
    end if;
    if amount is null or amount not between 1 and 999999999999 or due is null or not isfinite(due) then
      raise exception 'Confira o valor e o vencimento da conta.';
    end if;
    insert into public.finance_payables(clinic_id,supplier,title,due_on,amount_cents,created_by)
      values(p_clinic,supplier,title,due,amount,actor) returning id into result_id;
  else
    select p.* into payable from public.finance_payables p
      where p.clinic_id=p_clinic and p.id=(p_data->>'payable_id')::uuid and p.cancelled_at is null;
    if not found then raise exception 'Conta a pagar ativa não encontrada.'; end if;

    if p_operation='payable_cancel' then
      if payable.paid_cents>0 then raise exception 'Esta conta já tem pagamento registrado.'; end if;
      if length(description) not between 3 and 250 then raise exception 'Informe o motivo do cancelamento.'; end if;
      update public.finance_payables p set cancelled_at=now(),cancelled_by=actor,cancellation_reason=description
        where p.clinic_id=p_clinic and p.id=payable.id returning id into result_id;
    else
      today := private.finance_today(p_clinic);
      day := coalesce((p_data->>'day')::date,today);
      method := p_data->>'method';
      if not isfinite(day) or day>today then raise exception 'Informe uma data até hoje.'; end if;
      if exists(select 1 from public.finance_closings c where c.clinic_id=p_clinic and c.closed_on=day) then
        raise exception 'O caixa desta data já foi fechado.';
      end if;
      if amount is null or amount < 1 then raise exception 'Confira o valor do pagamento.'; end if;
      if amount > payable.amount_cents-payable.paid_cents then raise exception 'O pagamento supera o saldo da conta.'; end if;
      if method is null or method not in ('cash','pix','credit_card','debit_card','transfer','boleto','other') then
        raise exception 'Selecione o meio de pagamento.';
      end if;
      if length(description)>250 then raise exception 'A observação deve ter até 250 caracteres.'; end if;

      insert into public.finance_movements(clinic_id,payable_id,kind,method,amount_cents,movement_on,description,created_by,operator_name)
        values(p_clinic,payable.id,'expense',method,amount,day,description,actor,operator) returning id into result_id;
      update public.finance_payables p set paid_cents=p.paid_cents+amount
        where p.clinic_id=p_clinic and p.id=payable.id;
    end if;
  end if;

  insert into private.finance_requests values(p_clinic,p_request,p_operation,result_id);
  return result_id;
end;
$$;

revoke all on function private.finance_payables_mutate(uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function private.finance_payables_mutate(uuid,text,uuid,jsonb) to authenticated;
create function public.finance_payables_mutate(p_clinic uuid,p_operation text,p_request uuid,p_data jsonb)
returns uuid language sql set search_path = '' as $$
  select private.finance_payables_mutate(p_clinic,p_operation,p_request,p_data);
$$;

create function public.finance_payables_page(p_clinic uuid,p_filter text,p_search text,p_offset integer)
returns jsonb language sql stable set search_path = '' as $$
  with clock as materialized (
    select private.finance_today(p_clinic) as today
  ), balances as (
    select coalesce(sum(p.amount_cents-p.paid_cents),0) as open_cents,
      coalesce(sum(p.amount_cents-p.paid_cents) filter (where p.due_on<(select today from clock)),0) as overdue_cents
    from public.finance_payables p
    where p.clinic_id=p_clinic and p.cancelled_at is null and p.paid_cents<p.amount_cents
  ), items as (
    select p.id,p.supplier,p.title,p.due_on,p.amount_cents,p.paid_cents,p.cancelled_at
    from public.finance_payables p
    where p.clinic_id=p_clinic
      and case p_filter
        when 'open' then p.cancelled_at is null and p.paid_cents<p.amount_cents
        when 'overdue' then p.cancelled_at is null and p.paid_cents<p.amount_cents and p.due_on<(select today from clock)
        when 'paid' then p.cancelled_at is null and p.paid_cents=p.amount_cents
        else true end
      and (coalesce(p_search,'')='' or strpos(lower(p.supplier),lower(left(p_search,100)))>0
        or strpos(lower(p.title),lower(left(p_search,100)))>0)
    order by p.due_on,p.id offset greatest(coalesce(p_offset,0),0) limit 21
  )
  select to_jsonb(balances)||jsonb_build_object(
    'today',(select today from clock),
    'items',coalesce((select jsonb_agg(to_jsonb(items) order by due_on,id) from items),'[]'::jsonb)
  ) from balances
  where private.is_member(p_clinic,'{admin,manager,receptionist}');
$$;

create function public.finance_day_plan(p_clinic uuid,p_day date,p_receivables_offset integer,p_payables_offset integer)
returns jsonb language sql stable set search_path = '' as $$
  with receivables as materialized (
    select i.id,c.title,p.full_name as name,i.amount_cents,i.paid_cents
    from public.finance_installments i
    join public.finance_charges c on c.clinic_id=i.clinic_id and c.id=i.charge_id
    join public.patients p on p.clinic_id=c.clinic_id and p.id=c.patient_id
    where i.clinic_id=p_clinic and i.due_on=p_day and c.cancelled_at is null
  ), payables as materialized (
    select p.id,p.title,p.supplier as name,p.amount_cents,p.paid_cents
    from public.finance_payables p
    where p.clinic_id=p_clinic and p.due_on=p_day and p.cancelled_at is null
  )
  select jsonb_build_object(
    'receivables',(select jsonb_build_object(
      'total_cents',coalesce(sum(amount_cents),0),
      'open_cents',coalesce(sum(amount_cents-paid_cents),0),
      'items',coalesce((select jsonb_agg(to_jsonb(item) order by item.id) from (
        select * from receivables order by id offset greatest(coalesce(p_receivables_offset,0),0) limit 21
      ) item),'[]'::jsonb)
    ) from receivables),
    'payables',(select jsonb_build_object(
      'total_cents',coalesce(sum(amount_cents),0),
      'open_cents',coalesce(sum(amount_cents-paid_cents),0),
      'items',coalesce((select jsonb_agg(to_jsonb(item) order by item.id) from (
        select * from payables order by id offset greatest(coalesce(p_payables_offset,0),0) limit 21
      ) item),'[]'::jsonb)
    ) from payables)
  ) where private.is_member(p_clinic,'{admin,manager,receptionist}');
$$;

create or replace function public.finance_day_movements(p_clinic uuid,p_day date,p_offset integer)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(item) order by item.created_at desc,item.id desc),'[]'::jsonb)
  from (
    select m.*,c.title as charge_title,p.full_name as patient_name,
      payable.title as payable_title,payable.supplier as supplier,
      case when m.kind='payment' then m.amount_cents-coalesce((
        select sum(r.amount_cents) from public.finance_movements r where r.clinic_id=m.clinic_id and r.refund_of=m.id
      ),0) else 0 end as refundable_cents
    from public.finance_movements m
    left join public.finance_installments i on i.clinic_id=m.clinic_id and i.id=m.installment_id
    left join public.finance_charges c on c.clinic_id=i.clinic_id and c.id=i.charge_id
    left join public.patients p on p.clinic_id=c.clinic_id and p.id=c.patient_id
    left join public.finance_payables payable on payable.clinic_id=m.clinic_id and payable.id=m.payable_id
    where m.clinic_id=p_clinic and m.movement_on=p_day
    order by m.created_at desc,m.id desc offset greatest(coalesce(p_offset,0),0) limit 21
  ) as item;
$$;

revoke all on function public.finance_payables_mutate(uuid,text,uuid,jsonb),
  public.finance_payables_page(uuid,text,text,integer),public.finance_day_plan(uuid,date,integer,integer) from public,anon;
grant execute on function public.finance_payables_mutate(uuid,text,uuid,jsonb),
  public.finance_payables_page(uuid,text,text,integer),public.finance_day_plan(uuid,date,integer,integer) to authenticated;
alter publication supabase_realtime add table public.finance_payables;
