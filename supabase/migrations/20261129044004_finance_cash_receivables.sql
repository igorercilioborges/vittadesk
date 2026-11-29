create table public.finance_charges (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  patient_id uuid not null,
  appointment_id uuid,
  title text not null check (length(title) between 2 and 200),
  gross_cents bigint not null check (gross_cents between 1 and 999999999999),
  discount_cents bigint not null check (discount_cents >= 0 and discount_cents < gross_cents),
  created_by uuid,
  created_at timestamptz not null default now(),
  cancelled_at timestamptz,
  cancelled_by uuid,
  cancellation_reason text,
  unique (clinic_id,id),
  foreign key (clinic_id,patient_id) references public.patients(clinic_id,id),
  foreign key (clinic_id,appointment_id) references public.appointments(clinic_id,id)
);
create index finance_charges_by_patient on public.finance_charges(clinic_id,patient_id);
create unique index finance_charges_active_appointment on public.finance_charges(clinic_id,appointment_id)
  where cancelled_at is null;

create table public.finance_installments (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  charge_id uuid not null,
  installment integer not null check(installment between 1 and 24),
  due_on date not null,
  amount_cents bigint not null check(amount_cents between 1 and 999999999999),
  paid_cents bigint not null default 0 check(paid_cents between 0 and amount_cents),
  unique(clinic_id,id),
  unique(clinic_id,charge_id,installment),
  foreign key(clinic_id,charge_id) references public.finance_charges(clinic_id,id) on delete cascade
);
create index finance_installments_by_date on public.finance_installments(clinic_id,due_on,id);

create table public.finance_movements (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  installment_id uuid,
  refund_of uuid,
  kind text not null check(kind in ('payment','refund','expense')),
  method text not null check(method in ('cash','pix','credit_card','debit_card','transfer','boleto','other')),
  amount_cents bigint not null check(amount_cents between 1 and 999999999999),
  movement_on date not null,
  description text not null default '' check(length(description) <= 250),
  created_by uuid not null,
  operator_name text not null,
  created_at timestamptz not null default now(),
  unique(clinic_id,id),
  foreign key(clinic_id,installment_id) references public.finance_installments(clinic_id,id) on delete cascade,
  foreign key(clinic_id,refund_of) references public.finance_movements(clinic_id,id) on delete cascade,
  check ((kind = 'expense' and installment_id is null and refund_of is null)
     or (kind = 'payment' and installment_id is not null and refund_of is null)
     or (kind = 'refund' and installment_id is not null and refund_of is not null))
);
create index finance_movements_by_day on public.finance_movements(clinic_id,movement_on,created_at desc,id);
create index finance_movements_by_installment on public.finance_movements(clinic_id,installment_id);
create index finance_refunds_by_payment on public.finance_movements(clinic_id,refund_of) where refund_of is not null;

create table public.finance_closings (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  closed_on date not null,
  received_cents bigint not null,
  refund_cents bigint not null,
  expense_cents bigint not null,
  counted_cents bigint not null,
  difference_cents bigint generated always as (counted_cents - received_cents + refund_cents + expense_cents) stored,
  notes text not null check(length(notes) <= 250),
  created_by uuid not null,
  operator_name text not null,
  created_at timestamptz not null default now(),
  unique(clinic_id,closed_on)
);
create table private.finance_requests (
  clinic_id uuid not null references public.clinics on delete cascade,
  request_id uuid not null,
  operation text not null,
  result_id uuid not null,
  primary key(clinic_id,request_id)
);
revoke all on private.finance_requests from public,anon,authenticated;

do $$
declare relation text;
begin
  foreach relation in array array['finance_charges','finance_installments','finance_movements','finance_closings'] loop
    execute format('alter table public.%I enable row level security',relation);
    execute format('revoke all on public.%I from public,anon,authenticated',relation);
    execute format('grant select on public.%I to authenticated',relation);
    execute format('create policy finance_staff_read on public.%I for select to authenticated using (private.is_member(clinic_id,''{admin,manager,receptionist}''))',relation);
  end loop;
end $$;

create function private.finance_today(p_clinic uuid)
returns date language sql stable set search_path = '' as $$
  select (now() at time zone coalesce(tz.name,'America/Sao_Paulo'))::date
  from public.clinics c left join pg_catalog.pg_timezone_names tz on tz.name=c.settings->>'timezone'
  where c.id=p_clinic;
$$;
revoke all on function private.finance_today(uuid) from public,anon;
grant execute on function private.finance_today(uuid) to authenticated;

create function private.finance_lock(p_clinic uuid)
returns void language sql set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('vittadesk-finance:'||p_clinic::text,0));
$$;
revoke all on function private.finance_lock(uuid) from public,anon,authenticated;

create function private.finance_new_charge(
  p_clinic uuid, p_patient uuid, p_appointment uuid, p_title text,
  p_gross bigint, p_discount bigint, p_due date, p_parts integer, p_actor uuid
)
returns uuid language plpgsql set search_path = '' as $$
declare
  charge uuid;
  total bigint := p_gross-p_discount;
begin
  if p_gross is null or p_gross not between 1 and 999999999999 or p_discount is null
    or p_discount < 0 or p_discount >= p_gross or p_parts is null or p_parts not between 1 and 24
    or total < p_parts or p_due is null then
    raise exception 'Confira o valor, o desconto, o vencimento e a quantidade de parcelas.';
  end if;
  insert into public.finance_charges(clinic_id,patient_id,appointment_id,title,gross_cents,discount_cents,created_by)
    values(p_clinic,p_patient,p_appointment,p_title,p_gross,p_discount,p_actor)
    on conflict(clinic_id,appointment_id) where cancelled_at is null do nothing returning id into charge;
  if charge is null then return null; end if;
  insert into public.finance_installments(clinic_id,charge_id,installment,due_on,amount_cents)
    select p_clinic,charge,part,(p_due+make_interval(months=>part-1))::date,
      total/p_parts + case when part <= total%p_parts then 1 else 0 end
    from generate_series(1,p_parts) as parts(part);
  return charge;
end;
$$;
revoke all on function private.finance_new_charge(uuid,uuid,uuid,text,bigint,bigint,date,integer,uuid)
  from public,anon,authenticated;

create function private.finance_on_completed_appointment()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  charge_title text;
begin
  if new.status<>'completed' or new.payment_status<>'pending' or new.price<=0 then return new; end if;
  if tg_op='UPDATE' and old.status='completed' then return new; end if;
  select t.name into charge_title
    from public.clinics c
    join public.patients p on p.clinic_id=c.id and p.id=new.patient_id
    join public.appointment_tags t on t.clinic_id=c.id and t.id=new.tag_id
    where c.id=new.clinic_id and c.settings->'finance_auto_charge'='true'::jsonb
      and p.insurance_type='particular';
  if not found then return new; end if;
  charge_title := left(trim(charge_title),200);
  if length(charge_title)<2 then charge_title := 'Atendimento'; end if;
  perform private.finance_lock(new.clinic_id);
  perform private.finance_new_charge(new.clinic_id,new.patient_id,new.id,charge_title,
    (new.price*100)::bigint,0,private.finance_today(new.clinic_id),1,auth.uid());
  return new;
end;
$$;
revoke all on function private.finance_on_completed_appointment() from public,anon,authenticated;
create trigger finance_completed_appointment
  after insert or update of status on public.appointments
  for each row execute function private.finance_on_completed_appointment();

create function private.finance_mutate(p_clinic uuid,p_operation text,p_request uuid,p_data jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  operator text;
  member_role public.member_role;
  day date;
  today date;
  description text := trim(coalesce(p_data->>'description',''));
  amount bigint := nullif(p_data->>'amount','')::bigint;
  method text := p_data->>'method';
  result_id uuid;
  previous_op text;
  selected_appointment public.appointments%rowtype;
  selected_installment public.finance_installments%rowtype;
  selected_payment public.finance_movements%rowtype;
  target_id uuid;
  expected bigint;
  income bigint;
  refunds bigint;
  expenses bigint;
  refunded bigint;
  patient uuid;
begin
  select name,role into operator,member_role
    from public.clinic_members where clinic_id=p_clinic and user_id=actor;
  if not found or member_role not in ('admin','manager','receptionist') then
    raise exception 'Permissão insuficiente nesta clínica.' using errcode='42501';
  end if;
  if p_operation not in ('charge','payment','refund','expense','close','cancel') or p_request is null then
    raise exception 'Operação financeira inválida.';
  end if;
  if p_operation in ('refund','expense','close','cancel') and member_role not in ('admin','manager') then
    raise exception 'Esta operação requer um gestor ou administrador.' using errcode='42501';
  end if;
  perform private.finance_lock(p_clinic);
  select f.result_id,f.operation into result_id,previous_op from private.finance_requests f
    where f.clinic_id=p_clinic and f.request_id=p_request;
  if found then
    if previous_op<>p_operation then raise exception 'Identificador já utilizado em outra operação.'; end if;
    return result_id;
  end if;
  today := private.finance_today(p_clinic);

  if p_operation='charge' then
    target_id := nullif(p_data->>'appointment_id','')::uuid;
    patient := nullif(p_data->>'patient_id','')::uuid;
    if target_id is not null then
      select * into selected_appointment from public.appointments
        where clinic_id=p_clinic and id=target_id and status in ('scheduled','confirmed','completed');
      if not found or selected_appointment.payment_status='paid' then
        raise exception 'Selecione um atendimento disponível sem marcação anterior de pagamento.';
      end if;
      patient := selected_appointment.patient_id;
    end if;
    if not exists(select 1 from public.patients where clinic_id=p_clinic and id=patient) then
      raise exception 'Selecione um paciente desta clínica.';
    end if;
    if length(description) not between 2 and 200 then raise exception 'Informe a descrição da cobrança.'; end if;
    result_id := private.finance_new_charge(p_clinic,patient,target_id,description,amount,
      coalesce((p_data->>'discount')::bigint,0),(p_data->>'due_on')::date,coalesce((p_data->>'parts')::integer,1),actor);
    if result_id is null then raise exception 'Já existe uma cobrança para este atendimento.'; end if;

  elsif p_operation='cancel' then
    target_id := (p_data->>'charge_id')::uuid;
    if length(description) not between 3 and 250 then raise exception 'Informe o motivo do cancelamento.'; end if;
    if exists(select 1 from public.finance_installments i where i.clinic_id=p_clinic and i.charge_id=target_id and i.paid_cents>0) then
      raise exception 'Estorne os pagamentos desta cobrança antes de cancelar.';
    end if;
    update public.finance_charges c set cancelled_at=now(),cancelled_by=actor,cancellation_reason=description
      where c.clinic_id=p_clinic and c.id=target_id and c.cancelled_at is null returning c.id into result_id;
    if result_id is null then raise exception 'Cobrança ativa não encontrada.'; end if;

  else
    day := coalesce((p_data->>'day')::date,today);
    if day>today then raise exception 'Informe uma data até hoje.'; end if;
    if exists(select 1 from public.finance_closings c where c.clinic_id=p_clinic and c.closed_on=day) then
      raise exception 'O caixa desta data já foi fechado.';
    end if;
    if amount is null or amount not between
      (case when p_operation='close' then -999999999999 else 1 end) and 999999999999 then
      raise exception 'Confira o valor informado.';
    end if;

    if p_operation='close' then
      select coalesce(sum(m.amount_cents) filter(where m.kind='payment'),0),
        coalesce(sum(m.amount_cents) filter(where m.kind='refund'),0),
        coalesce(sum(m.amount_cents) filter(where m.kind='expense'),0)
        into income,refunds,expenses
        from public.finance_movements m where m.clinic_id=p_clinic and m.movement_on=day;
      expected := income-refunds-expenses;
      if expected<>amount and length(description)<3 then
        raise exception 'Explique a diferença para fechar o caixa.';
      end if;
      insert into public.finance_closings(clinic_id,closed_on,received_cents,refund_cents,expense_cents,counted_cents,notes,created_by,operator_name)
        values(p_clinic,day,income,refunds,expenses,amount,description,actor,operator) returning id into result_id;
    elsif p_operation='expense' then
      if length(description) not between 3 and 250 then raise exception 'Informe a descrição da despesa.'; end if;
      insert into public.finance_movements(clinic_id,kind,method,amount_cents,movement_on,description,created_by,operator_name)
        values(p_clinic,'expense',method,amount,day,description,actor,operator) returning id into result_id;
    else
      if p_operation='refund' then
        select * into selected_payment from public.finance_movements m
          where m.clinic_id=p_clinic and m.id=(p_data->>'payment_id')::uuid and m.kind='payment';
        if not found then raise exception 'Pagamento não encontrado.'; end if;
        if length(description) not between 3 and 250 then raise exception 'Informe o motivo do estorno.'; end if;
        if day<selected_payment.movement_on then raise exception 'O estorno precisa ocorrer a partir da data do pagamento.'; end if;
        select coalesce(sum(m.amount_cents),0) into refunded from public.finance_movements m
          where m.clinic_id=p_clinic and m.refund_of=selected_payment.id;
        if amount>selected_payment.amount_cents-refunded then raise exception 'O estorno supera o saldo do pagamento.'; end if;
        target_id := selected_payment.installment_id;
        method := selected_payment.method;
      else
        target_id := (p_data->>'installment_id')::uuid;
      end if;
      select i.* into selected_installment from public.finance_installments i
        join public.finance_charges c on c.clinic_id=i.clinic_id and c.id=i.charge_id
        where i.clinic_id=p_clinic and i.id=target_id and c.cancelled_at is null;
      if not found then raise exception 'Parcela ativa não encontrada.'; end if;
      if p_operation='payment' and amount>selected_installment.amount_cents-selected_installment.paid_cents then
        raise exception 'O pagamento supera o saldo da parcela.';
      end if;
      insert into public.finance_movements(clinic_id,installment_id,refund_of,kind,method,amount_cents,movement_on,description,created_by,operator_name)
        values(p_clinic,target_id,selected_payment.id,p_operation,method,amount,day,description,actor,operator)
        returning id into result_id;
      update public.finance_installments i set paid_cents=i.paid_cents+
        case when p_operation='payment' then amount else -amount end
        where i.clinic_id=p_clinic and i.id=target_id;
    end if;
  end if;

  insert into private.finance_requests values(p_clinic,p_request,p_operation,result_id);
  return result_id;
end;
$$;
revoke all on function private.finance_mutate(uuid,text,uuid,jsonb) from public,anon,authenticated;
grant execute on function private.finance_mutate(uuid,text,uuid,jsonb) to authenticated;
create function public.finance_mutate(p_clinic uuid,p_operation text,p_request uuid,p_data jsonb)
returns uuid language sql set search_path = '' as $$
  select private.finance_mutate(p_clinic,p_operation,p_request,p_data);
$$;
revoke all on function public.finance_mutate(uuid,text,uuid,jsonb) from public,anon;
grant execute on function public.finance_mutate(uuid,text,uuid,jsonb) to authenticated;

create function public.finance_summary(p_clinic uuid,p_day date)
returns jsonb language sql stable set search_path = '' as $$
  with clock as materialized (select private.finance_today(p_clinic) as today), balances as (
    select coalesce(sum(i.amount_cents-i.paid_cents),0) as open_cents,
      coalesce(sum(i.amount_cents-i.paid_cents) filter(where i.due_on<(select today from clock)),0) as overdue_cents
    from public.finance_installments i join public.finance_charges c on c.clinic_id=i.clinic_id and c.id=i.charge_id
    where i.clinic_id=p_clinic and c.cancelled_at is null and i.paid_cents<i.amount_cents
  ), movements as (
    select coalesce(sum(amount_cents) filter(where kind='payment'),0) as received_cents,
      coalesce(sum(amount_cents) filter(where kind='refund'),0) as refund_cents,
      coalesce(sum(amount_cents) filter(where kind='expense'),0) as expense_cents
    from public.finance_movements where clinic_id=p_clinic and movement_on=p_day
  ), methods as (
    select method,sum(case when kind='payment' then amount_cents else -amount_cents end) as net
    from public.finance_movements where clinic_id=p_clinic and movement_on=p_day group by method
  )
  select to_jsonb(balances)||to_jsonb(movements)||jsonb_build_object(
    'today',(select today from clock),
    'net_cents',movements.received_cents-movements.refund_cents-movements.expense_cents,
    'methods',coalesce((select jsonb_agg(to_jsonb(methods) order by method) from methods),'[]'::jsonb),
    'closing',(select to_jsonb(c) from public.finance_closings c where c.clinic_id=p_clinic and c.closed_on=p_day)
  ) from balances,movements
  where private.is_member(p_clinic,'{admin,manager,receptionist}');
$$;

create function public.finance_list_installments(p_clinic uuid,p_filter text,p_search text,p_offset integer)
returns jsonb language sql stable set search_path = '' as $$
  with clock as materialized (select private.finance_today(p_clinic) as today)
  select coalesce(jsonb_agg(to_jsonb(item) order by item.due_on,item.id),'[]'::jsonb)
  from (
    select i.id,i.charge_id,i.installment,i.due_on,i.amount_cents,i.paid_cents,c.title,c.gross_cents,c.discount_cents,
      c.cancelled_at,p.full_name as patient_name,
      parts.count as parts, parts.paid_cents as charge_paid_cents
    from public.finance_installments i
    join public.finance_charges c on c.clinic_id=i.clinic_id and c.id=i.charge_id
    join public.patients p on p.clinic_id=c.clinic_id and p.id=c.patient_id
    cross join lateral (
      select count(*) as count, sum(part.paid_cents) as paid_cents
      from public.finance_installments part where part.clinic_id=i.clinic_id and part.charge_id=i.charge_id
    ) parts
    where i.clinic_id=p_clinic
      and case p_filter
        when 'overdue' then c.cancelled_at is null and i.paid_cents<i.amount_cents and i.due_on<(select today from clock)
        when 'open' then c.cancelled_at is null and i.paid_cents<i.amount_cents
        when 'paid' then c.cancelled_at is null and i.paid_cents=i.amount_cents
        else true end
      and (coalesce(p_search,'')='' or strpos(lower(p.full_name),lower(left(p_search,100)))>0
        or strpos(lower(c.title),lower(left(p_search,100)))>0)
    order by i.due_on,i.id offset greatest(coalesce(p_offset,0),0) limit 21
  ) as item;
$$;

create function public.finance_day_movements(p_clinic uuid,p_day date,p_offset integer)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(item) order by item.created_at desc,item.id desc),'[]'::jsonb)
  from (
    select m.*,c.title as charge_title,p.full_name as patient_name,
      case when m.kind='payment' then m.amount_cents-coalesce((
        select sum(r.amount_cents) from public.finance_movements r where r.clinic_id=m.clinic_id and r.refund_of=m.id
      ),0) else 0 end as refundable_cents
    from public.finance_movements m
    left join public.finance_installments i on i.clinic_id=m.clinic_id and i.id=m.installment_id
    left join public.finance_charges c on c.clinic_id=i.clinic_id and c.id=i.charge_id
    left join public.patients p on p.clinic_id=c.clinic_id and p.id=c.patient_id
    where m.clinic_id=p_clinic and m.movement_on=p_day
    order by m.created_at desc,m.id desc offset greatest(coalesce(p_offset,0),0) limit 21
  ) as item;
$$;
revoke all on function public.finance_summary(uuid,date),public.finance_list_installments(uuid,text,text,integer),
  public.finance_day_movements(uuid,date,integer) from public,anon;
grant execute on function public.finance_summary(uuid,date),public.finance_list_installments(uuid,text,text,integer),
  public.finance_day_movements(uuid,date,integer) to authenticated;
alter publication supabase_realtime add table public.finance_charges,public.finance_installments,public.finance_movements,public.finance_closings;
