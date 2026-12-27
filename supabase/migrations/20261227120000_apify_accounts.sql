-- ============================================================
-- Renta Segura — Cuentas de Apify administradas desde el panel.
-- Requiere 20261128000000_apify_incremental_sync.sql y la extensión Vault
-- (incluida en Supabase). Idempotente. No modifica datos existentes, salvo
-- asignar a la cuenta original las corridas ya registradas.
--
-- Credenciales: el token y el secreto del webhook viven cifrados en Vault; en
-- la tabla solo hay referencias. Todo es exclusivo de service_role: el panel
-- pasa por /api/apify/accounts, que nunca devuelve credenciales.
-- ============================================================
do $$ begin
  if to_regclass('vault.decrypted_secrets') is null then
    raise exception 'Falta la extensión Vault: actívala en Supabase → Database → Extensions (supabase_vault).';
  end if;
end $$;

create table if not exists public.apify_accounts (
  id uuid primary key default gen_random_uuid(),
  label text not null check (char_length(btrim(label)) between 1 and 60),
  -- La cuenta con la que nació el proyecto. Mientras no tenga token propio
  -- usa APIFY_TOKEN / APIFY_TASK_ID / APIFY_WEBHOOK_SECRET.
  is_original boolean not null default false,
  is_active boolean not null default false,
  token_secret_id uuid,
  webhook_secret_id uuid,
  task_id text,
  apify_user_id text,
  apify_username text,
  authorization_confirmed_at timestamptz,
  authorization_confirmed_by text,
  authorization_ref text,
  -- false = tope y corte salen de las variables de entorno (solo la original).
  limits_managed boolean not null default false,
  monthly_budget_usd numeric check (monthly_budget_usd > 0),
  auto_pause boolean not null default false,
  -- Última consulta a Apify: se muestra si Apify no responde.
  last_checked_at timestamptz,
  last_check_ok boolean,
  last_check_detail text,
  usage_usd numeric,
  usage_limit_usd numeric,
  cycle_start timestamptz,
  cycle_end timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint apify_accounts_authorized check (is_original or authorization_confirmed_at is not null),
  constraint apify_accounts_deleted_inactive check (deleted_at is null or not is_active)
);
-- Una sola activa y una sola original; sin nombres ni cuentas repetidas.
create unique index if not exists apify_accounts_one_active on public.apify_accounts (is_active) where is_active;
create unique index if not exists apify_accounts_one_original on public.apify_accounts (is_original) where is_original;
create unique index if not exists apify_accounts_label_unique on public.apify_accounts (lower(btrim(label))) where deleted_at is null;
create unique index if not exists apify_accounts_user_unique on public.apify_accounts (apify_user_id)
  where deleted_at is null and apify_user_id is not null;

insert into public.apify_accounts (label, is_original, is_active)
select 'Cuenta principal', true, true
where not exists (select 1 from public.apify_accounts where is_original);

-- Historial y costo por cuenta.
alter table public.apify_sync_runs add column if not exists account_id uuid references public.apify_accounts (id);
alter table public.apify_sync_runs add column if not exists cost_usd numeric;
create index if not exists apify_sync_runs_account_idx on public.apify_sync_runs (account_id, started_at desc);
-- Todo lo anterior a esta migración salió de la cuenta original.
update public.apify_sync_runs set account_id = (select id from public.apify_accounts where is_original)
where account_id is null;

-- ------------------------------------------------------------
-- Funciones (solo service_role)
-- ------------------------------------------------------------
create or replace function public.create_apify_account(
  p_label text, p_token text, p_webhook_secret text, p_task_id text, p_user_id text, p_username text,
  p_budget_usd numeric, p_auto_pause boolean, p_authorized_by text, p_authorization_ref text
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid := gen_random_uuid();
begin
  if coalesce(p_token, '') = '' or coalesce(p_webhook_secret, '') = '' or coalesce(p_authorized_by, '') = '' then
    raise exception 'Faltan datos obligatorios' using errcode = '22023';
  end if;
  insert into public.apify_accounts (
    id, label, task_id, apify_user_id, apify_username, limits_managed, monthly_budget_usd, auto_pause,
    authorization_confirmed_at, authorization_confirmed_by, authorization_ref, token_secret_id, webhook_secret_id
  ) values (
    v_id, btrim(p_label), p_task_id, p_user_id, p_username, true, p_budget_usd, coalesce(p_auto_pause, false),
    now(), p_authorized_by, nullif(btrim(p_authorization_ref), ''),
    vault.create_secret(p_token, 'apify_token_' || v_id, 'Token de Apify'),
    vault.create_secret(p_webhook_secret, 'apify_webhook_' || v_id, 'Secreto del webhook de Apify')
  );
  return v_id;
end $$;

-- Cambia el token. En la cuenta original, la primera vez guarda también la
-- Task y el secreto del webhook que estaban en Vercel.
create or replace function public.set_apify_account_token(
  p_id uuid, p_token text, p_webhook_secret text, p_task_id text, p_user_id text, p_username text
) returns void
language plpgsql security definer set search_path = '' as $$
declare a public.apify_accounts;
begin
  select * into a from public.apify_accounts where id = p_id and deleted_at is null for update;
  if not found then raise exception 'La cuenta no existe' using errcode = 'P0002'; end if;
  if coalesce(p_token, '') = '' then raise exception 'Token vacío' using errcode = '22023'; end if;
  if a.token_secret_id is null then
    if coalesce(p_webhook_secret, '') = '' or coalesce(p_task_id, '') = '' then
      raise exception 'Faltan datos obligatorios' using errcode = '22023';
    end if;
    a.token_secret_id := vault.create_secret(p_token, 'apify_token_' || p_id, 'Token de Apify');
    a.webhook_secret_id := vault.create_secret(p_webhook_secret, 'apify_webhook_' || p_id, 'Secreto del webhook de Apify');
    a.task_id := p_task_id;
  else
    perform vault.update_secret(a.token_secret_id, p_token);
  end if;
  update public.apify_accounts set token_secret_id = a.token_secret_id, webhook_secret_id = a.webhook_secret_id,
    task_id = a.task_id, apify_user_id = p_user_id, apify_username = p_username, updated_at = now()
  where id = p_id;
end $$;

create or replace function public.get_apify_account_secrets(p_id uuid)
returns table (token text, webhook_secret text)
language sql stable security definer set search_path = '' as $$
  select t.decrypted_secret, w.decrypted_secret
  from public.apify_accounts a
  join vault.decrypted_secrets t on t.id = a.token_secret_id
  join vault.decrypted_secrets w on w.id = a.webhook_secret_id
  where a.id = p_id and a.deleted_at is null
$$;

create or replace function public.activate_apify_account(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  -- Serializa cambios simultáneos.
  perform 1 from public.apify_accounts where deleted_at is null order by id for update;
  if not exists (select 1 from public.apify_accounts where id = p_id and deleted_at is null) then
    raise exception 'La cuenta no existe' using errcode = 'P0002';
  end if;
  update public.apify_accounts set is_active = false, updated_at = now() where is_active and id <> p_id;
  update public.apify_accounts set is_active = true, updated_at = now() where id = p_id and not is_active;
end $$;

-- Borra las credenciales y conserva la fila para el historial.
create or replace function public.delete_apify_account(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare a public.apify_accounts;
begin
  select * into a from public.apify_accounts where id = p_id and deleted_at is null for update;
  if not found then raise exception 'La cuenta no existe' using errcode = 'P0002'; end if;
  if a.is_active then raise exception 'No se puede eliminar la cuenta activa' using errcode = '55000'; end if;
  if a.is_original then raise exception 'No se puede eliminar la cuenta original' using errcode = '55000'; end if;
  delete from vault.secrets where id in (a.token_secret_id, a.webhook_secret_id);
  update public.apify_accounts set token_secret_id = null, webhook_secret_id = null, deleted_at = now(), updated_at = now()
  where id = p_id;
end $$;

-- p_costs: {"<apify_run_id>": 0.23, ...}. Solo toca corridas de esa cuenta.
create or replace function public.record_apify_run_costs(p_account_id uuid, p_costs jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  update public.apify_sync_runs r set cost_usd = c.value::numeric
  from jsonb_each_text(p_costs) c
  where r.apify_run_id = c.key and r.account_id = p_account_id and r.cost_usd is distinct from c.value::numeric;
  get diagnostics n = row_count;
  return n;
end $$;

create or replace function public.apify_account_history()
returns table (account_id uuid, month date, runs bigint, failed bigint, posts bigint, saved bigint, cost_usd numeric, runs_without_cost bigint)
language sql stable security definer set search_path = '' as $$
  select r.account_id, date_trunc('month', r.started_at at time zone 'America/Tijuana')::date,
    count(*), count(*) filter (where r.status = 'failed'), coalesce(sum(r.posts_extracted), 0),
    coalesce(sum(r.posts_saved), 0), coalesce(sum(r.cost_usd), 0), count(*) filter (where r.cost_usd is null)
  from public.apify_sync_runs r
  where r.account_id is not null
  group by 1, 2 order by 2 desc
$$;

-- ------------------------------------------------------------
-- Seguridad: sin acceso para clientes, ni de lectura.
-- ------------------------------------------------------------
alter table public.apify_accounts enable row level security;
revoke all on public.apify_accounts from public, anon, authenticated;
grant select, update on public.apify_accounts to service_role;

do $$
declare fn text;
begin
  foreach fn in array array[
    'create_apify_account(text,text,text,text,text,text,numeric,boolean,text,text)',
    'set_apify_account_token(uuid,text,text,text,text,text)',
    'get_apify_account_secrets(uuid)',
    'activate_apify_account(uuid)',
    'delete_apify_account(uuid)',
    'record_apify_run_costs(uuid,jsonb)',
    'apify_account_history()'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end $$;
