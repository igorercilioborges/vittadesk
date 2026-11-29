create table public.whatsapp_contacts (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  account_phone text not null check (account_phone ~ '^[0-9]{6,15}$'),
  jid text not null check (jid ~ '^[0-9]+@(s\.whatsapp\.net|lid)$'),
  phone text check (phone ~ '^[0-9]{6,15}$'),
  saved_name text,
  display_name text,
  photo_url text,
  photo_checked_at timestamptz,
  unique (clinic_id, account_phone, jid)
);
create index whatsapp_contacts_phone on public.whatsapp_contacts(clinic_id, account_phone, phone);
alter table public.whatsapp_contacts enable row level security;
revoke all on public.whatsapp_contacts from public, anon, authenticated;
grant all on public.whatsapp_contacts to service_role;
grant select on public.whatsapp_contacts to authenticated;
create policy whatsapp_contacts_staff on public.whatsapp_contacts for select to authenticated
  using (private.is_member(clinic_id,'{admin,manager,receptionist}') and exists (
    select 1 from public.whatsapp_sessions s where s.clinic_id=whatsapp_contacts.clinic_id
      and s.phone_number=whatsapp_contacts.account_phone
  ));

create table public.clinic_fiscal_profiles (
  clinic_id uuid primary key references public.clinics on delete cascade,
  legal_name text not null check (length(legal_name) between 2 and 150),
  cnpj text not null check (cnpj ~ '^[0-9]{14}$'),
  partner_name text not null default '' check (length(partner_name) <= 150),
  tax_regime text not null check (tax_regime in ('mei','simples','lucro_presumido','lucro_real','outro')),
  municipality text not null check (municipality ~ '^[0-9]{7}$'),
  municipal_registration text not null default '' check (length(municipal_registration) <= 15),
  dps_series text not null check (dps_series ~ '^[0-9]{1,5}$' and dps_series::int > 0),
  simples_calculation text check (simples_calculation in ('1','2','3')),
  check (tax_regime <> 'simples' or simples_calculation is not null)
);
create table public.clinic_fiscal_certificates (
  clinic_id uuid primary key references public.clinics on delete cascade,
  cnpj text not null,
  expires_at timestamptz not null,
  fingerprint text not null,
  credential jsonb not null
);
create table public.fiscal_services (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  name text not null check(length(name) between 2 and 120),
  description text not null check(length(description) between 2 and 2000),
  national_code text not null check(national_code ~ '^[0-9]{6}$'),
  municipal_code text not null default '' check(municipal_code = '' or municipal_code ~ '^[0-9]{3}$'),
  nbs_code text not null default '' check(nbs_code = '' or nbs_code ~ '^[0-9]{9}$'),
  default_price numeric(14,2) not null check(default_price > 0),
  unique (clinic_id,id)
);
create table public.nfse_documents (
  id uuid primary key default gen_random_uuid(),
  clinic_id uuid not null references public.clinics on delete cascade,
  request_id uuid not null,
  environment text not null check(environment in ('homologacao','producao')),
  issuer_cnpj text not null,
  dps_number bigint not null check(dps_number between 1 and 999999999999999),
  dps_id text not null check(dps_id ~ '^DPS[0-9]{42}$'),
  status text not null default 'processing' check(status in ('processing','authorized','rejected','uncertain')),
  recipient_name text not null,
  total numeric(14,2) not null check(total > 0),
  access_key text check (access_key ~ '^[0-9]{50}$'),
  nfse_xml text,
  response_detail text,
  created_at timestamptz not null default now(),
  unique(clinic_id,request_id),
  unique(environment,dps_id)
);
create index nfse_documents_clinic_recent on public.nfse_documents(clinic_id, created_at desc);
create table private.nfse_sequences (
  clinic_id uuid not null references public.clinics on delete cascade,
  environment text not null,
  series text not null,
  last_number bigint not null check(last_number between 1 and 999999999999999),
  primary key(clinic_id,environment,series)
);
revoke all on private.nfse_sequences from public,anon,authenticated;
grant select,insert,update on private.nfse_sequences to service_role;

do $$
declare t text;
begin
  foreach t in array array['clinic_fiscal_profiles','clinic_fiscal_certificates','fiscal_services','nfse_documents'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated',t);
    execute format('grant all on public.%I to service_role',t);
    execute format('create policy fiscal_managers_read on public.%I for select to authenticated using (private.is_member(clinic_id,''{admin,manager}''))',t);
  end loop;
  foreach t in array array['clinic_fiscal_profiles','fiscal_services'] loop
    execute format('grant select,insert,update on public.%I to authenticated',t);
    execute format('create policy fiscal_managers_write on public.%I for all to authenticated using (private.is_member(clinic_id,''{admin,manager}'')) with check (private.is_member(clinic_id,''{admin,manager}''))',t);
  end loop;
end $$;
grant select (clinic_id,cnpj,expires_at,fingerprint) on public.clinic_fiscal_certificates to authenticated;
grant select (id,clinic_id,environment,dps_id,status,recipient_name,total,access_key,response_detail,created_at)
  on public.nfse_documents to authenticated;

create function public.claim_nfse(
  p_clinic uuid, p_request uuid, p_environment text, p_cnpj text, p_municipality text,
  p_series text, p_recipient text, p_total numeric
)
returns table(document_id uuid, number bigint, identifier text, created boolean)
language plpgsql set search_path = '' as $$
declare
  current_document public.nfse_documents%rowtype;
  next_number bigint;
  canonical_series text := lpad(p_series,5,'0');
begin
  perform pg_advisory_xact_lock(hashtextextended(p_clinic::text || ':' || p_request::text,0));
  select d.* into current_document from public.nfse_documents d
    where d.clinic_id=p_clinic and d.request_id=p_request;
  if found then
    return query select current_document.id,current_document.dps_number,current_document.dps_id,false;
    return;
  end if;
  insert into private.nfse_sequences as seq(clinic_id,environment,series,last_number)
    values(p_clinic,p_environment,canonical_series,1)
    on conflict(clinic_id,environment,series) do update set last_number=seq.last_number+1
    returning last_number into next_number;
  insert into public.nfse_documents(clinic_id,request_id,environment,issuer_cnpj,dps_number,dps_id,recipient_name,total)
    values(p_clinic,p_request,p_environment,p_cnpj,next_number,
      'DPS'||p_municipality||'2'||p_cnpj||canonical_series||lpad(next_number::text,15,'0'),p_recipient,p_total)
    returning * into current_document;
  return query select current_document.id,current_document.dps_number,current_document.dps_id,true;
end;
$$;
revoke all on function public.claim_nfse(uuid,uuid,text,text,text,text,text,numeric) from public,anon,authenticated;
grant execute on function public.claim_nfse(uuid,uuid,text,text,text,text,text,numeric) to service_role;

create function public.sync_whatsapp_contacts(p_clinic uuid, p_phone text, p_contacts jsonb)
returns void language sql set search_path = '' as $$
  insert into public.whatsapp_contacts as current(clinic_id,account_phone,jid,phone,saved_name,display_name)
  select p_clinic,p_phone,row.jid,row.phone,row.saved_name,row.display_name
  from jsonb_to_recordset(p_contacts) as row(jid text,phone text,saved_name text,display_name text)
  on conflict(clinic_id,account_phone,jid) do update set
    phone=coalesce(excluded.phone,current.phone),
    saved_name=coalesce(excluded.saved_name,current.saved_name),
    display_name=coalesce(excluded.display_name,current.display_name);
$$;
revoke all on function public.sync_whatsapp_contacts(uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.sync_whatsapp_contacts(uuid,text,jsonb) to service_role;

-- Seed photo targets for existing conversations without marking them as saved contacts.
insert into public.whatsapp_contacts(clinic_id, account_phone, jid, phone)
select c.clinic_id, s.phone_number, c.remote_jid,
  case when c.phone ~ '^[0-9]{6,15}$' then c.phone end
from public.conversations c
join public.whatsapp_sessions s on s.clinic_id = c.clinic_id
where s.phone_number ~ '^[0-9]{6,15}$' and c.remote_jid ~ '^[0-9]+@(s\.whatsapp\.net|lid)$'
on conflict(clinic_id,account_phone,jid) do nothing;
