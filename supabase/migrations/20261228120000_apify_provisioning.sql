-- ============================================================
-- Renta Segura — Centro de control de la extracción: configuración y grupos de
-- Facebook del proyecto, y aprovisionamiento recuperable de cuentas de Apify.
-- Requiere 20261227120000_apify_accounts.sql. Idempotente y solo aditiva: el
-- código anterior sigue funcionando con ella aplicada (las funciones previas no
-- cambian; las nuevas son sobrecargas con la cuenta).
-- ============================================================
do $$ begin
  if to_regclass('public.apify_accounts') is null then
    raise exception 'Falta aplicar 20261227120000_apify_accounts.sql';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. Configuración de extracción del proyecto (una sola fila). La app la crea
-- a partir de la Task verificada; aquí no se inventan valores. Sin secretos:
-- la app solo guarda campos del esquema público del Actor.
-- ------------------------------------------------------------
create or replace function public.valid_apify_extraction_input(i jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(
    jsonb_typeof(i) = 'object'
    and not i ? 'startUrls' -- los grupos viven en fb_groups
    and jsonb_typeof(i -> 'resultsLimit') = 'number' and (i ->> 'resultsLimit')::numeric between 1 and 100
    and jsonb_typeof(i -> 'onlyPostsNewerThan') = 'string', false)
$$;

create table if not exists public.apify_extraction_config (
  id boolean primary key default true check (id),
  actor_id text not null check (actor_id <> ''),
  input jsonb not null constraint apify_extraction_config_input check (public.valid_apify_extraction_input(input)),
  task_options jsonb not null default '{}'::jsonb check (jsonb_typeof(task_options) = 'object'),
  cron text not null check (cron ~ '^\S+ \S+ \S+ \S+ \S+$'),
  timezone text not null check (timezone <> ''),
  default_budget_usd numeric not null default 4 check (default_budget_usd > 0),
  auto_pause boolean not null default true,
  source_account_id uuid references public.apify_accounts (id),
  -- Copia de la Task, el horario y el webhook tal como estaban, para poder volver.
  initial_state jsonb,
  -- Si se restauró esa copia, no se vuelve a sincronizar hasta que el operador active o cambie algo.
  restored_at timestamptz,
  version integer not null default 1,
  verified_at timestamptz not null default now(),
  updated_by text,
  updated_at timestamptz not null default now()
);

create or replace function public.bump_apify_extraction_config() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.version := old.version + 1;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists apify_extraction_config_version on public.apify_extraction_config;
create trigger apify_extraction_config_version before update on public.apify_extraction_config
  for each row execute function public.bump_apify_extraction_config();

-- ------------------------------------------------------------
-- Grupos de Facebook del proyecto. group_key es la misma clave de
-- fb_group_checkpoints y fb_scraped_posts: aquí está lo que se QUIERE extraer;
-- allá, lo que ya se extrajo. Eliminar es lógico: el historial y la
-- deduplicación se conservan, y volver a agregarlo lo recupera.
-- ------------------------------------------------------------
create table if not exists public.fb_groups (
  group_key text primary key check (group_key ~ '^g:'),
  url text not null check (url ~ '^https://www\.facebook\.com/groups/[A-Za-z0-9._-]+$'),
  name text check (char_length(btrim(name)) between 1 and 80),
  status text not null default 'active' check (status in ('active', 'paused')),
  -- null = el máximo general del proyecto.
  results_limit integer check (results_limit between 1 and 100),
  created_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

-- Al activar o reactivar un grupo tras más de un día sin extraerlo se empieza
-- de cero: el hueco fue una decisión, no un fallo que haya que recuperar (y pagar).
create or replace function public.fb_groups_before_write() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  if new.status = 'active' and new.deleted_at is null
     and (tg_op = 'INSERT' or old.status <> 'active' or old.deleted_at is not null)
     and coalesce(current_setting('renta.fb_groups_init', true), '') <> '1' then
    update public.fb_group_checkpoints c set covered_until = null, needs_recovery = false, recovery_from = null,
      recovery_attempts = 0, recovery_blocked = false, consecutive_errors = 0, last_error = null, status = 'pending', updated_at = now()
    where c.group_key = new.group_key and coalesce(c.last_success_at, '-infinity') < now() - interval '24 hours';
  end if;
  return new;
end $$;
drop trigger if exists fb_groups_before_write on public.fb_groups;
create trigger fb_groups_before_write before insert or update on public.fb_groups
  for each row execute function public.fb_groups_before_write();

-- Cualquier cambio de grupos es un cambio de la configuración: sube su versión.
create or replace function public.fb_groups_touch_config() returns trigger
language plpgsql set search_path = '' as $$
begin
  update public.apify_extraction_config set updated_at = now() where id;
  return null;
end $$;
drop trigger if exists fb_groups_touch_config on public.fb_groups;
create trigger fb_groups_touch_config after insert or update or delete on public.fb_groups
  for each statement execute function public.fb_groups_touch_config();

-- Configuración y grupos iniciales, todo o nada. Si ya existe no toca nada.
create or replace function public.init_apify_extraction(p_config jsonb, p_groups jsonb) returns boolean
language plpgsql set search_path = '' as $$
begin
  if coalesce(jsonb_array_length(p_groups), 0) = 0 then raise exception 'Sin grupos' using errcode = '22023'; end if;
  insert into public.apify_extraction_config (actor_id, input, task_options, cron, timezone, default_budget_usd, auto_pause, source_account_id, initial_state, updated_by)
  select c.actor_id, c.input, coalesce(c.task_options, '{}'::jsonb), c.cron, c.timezone, c.default_budget_usd, true, c.source_account_id, c.initial_state, c.updated_by
  from jsonb_to_record(p_config) as c (actor_id text, input jsonb, task_options jsonb, cron text, timezone text,
    default_budget_usd numeric, source_account_id uuid, initial_state jsonb, updated_by text)
  on conflict (id) do nothing;
  if not found then return false; end if;
  perform set_config('renta.fb_groups_init', '1', true);
  insert into public.fb_groups (group_key, url, created_by)
  select g.group_key, g.url, g.created_by from jsonb_to_recordset(p_groups) as g (group_key text, url text, created_by text)
  on conflict (group_key) do nothing;
  perform set_config('renta.fb_groups_init', '', true);
  return true;
end $$;

-- ------------------------------------------------------------
-- 2. Avance de la preparación de cada cuenta. Las que ya existían están listas.
-- ------------------------------------------------------------
alter table public.apify_accounts add column if not exists setup_status text not null default 'ready';
alter table public.apify_accounts alter column setup_status set default 'pending';
alter table public.apify_accounts add column if not exists setup_step text;
alter table public.apify_accounts add column if not exists setup_error text;
alter table public.apify_accounts add column if not exists setup_attempts integer not null default 0;
alter table public.apify_accounts add column if not exists setup_updated_at timestamptz;
-- Versión de la configuración que ya tiene su Task; distinta = falta sincronizar.
alter table public.apify_accounts add column if not exists synced_version integer;
do $$ begin
  alter table public.apify_accounts add constraint apify_accounts_setup_status_check
    check (setup_status in ('pending', 'running', 'failed', 'ready'));
exception when duplicate_object then null; end $$;

-- ------------------------------------------------------------
-- 3. Cada solicitud, con su cuenta. Cola, deduplicación y checkpoints siguen
-- siendo globales del proyecto.
-- ------------------------------------------------------------
alter table public.import_requests add column if not exists account_id uuid references public.apify_accounts (id);
update public.import_requests q set account_id = coalesce(
  (select r.account_id from public.apify_sync_runs r where r.apify_run_id = q.apify_run_id),
  (select a.id from public.apify_accounts a where a.is_original))
where q.account_id is null;
-- Costo máximo autorizado: mientras la corrida no termina, cuenta como gastado.
alter table public.import_requests add column if not exists max_cost_usd numeric check (max_cost_usd >= 0);
create index if not exists import_requests_account_idx on public.import_requests (account_id, created_at desc);

-- Qué trajo cada corrida por grupo: [{group_key, extracted, new, updated, truncated}].
alter table public.apify_sync_runs add column if not exists group_stats jsonb not null default '[]'::jsonb;

-- Historial individual: 30 días, totales y últimas extracciones de cada grupo.
-- El costo de una corrida se reparte según las publicaciones de cada grupo.
create or replace function public.fb_group_history()
returns table (group_key text, posts_total bigint, saved_total bigint, runs_30d bigint, extracted_30d bigint, new_30d bigint, cost_30d numeric, recent jsonb)
language sql stable set search_path = '' as $$
  with per_run as (
    select g ->> 'group_key' as group_key, r.started_at, r.status, r.run_kind, r.account_id,
      (g ->> 'extracted')::bigint as extracted, (g ->> 'new')::bigint as fresh, coalesce((g ->> 'truncated')::boolean, false) as truncated,
      case when r.posts_extracted > 0 then r.cost_usd * (g ->> 'extracted')::numeric / r.posts_extracted end as cost,
      row_number() over (partition by g ->> 'group_key' order by r.started_at desc) as n
    from public.apify_sync_runs r cross join lateral jsonb_array_elements(r.group_stats) g
  ), runs as (
    select p.group_key, count(*) filter (where p.started_at > now() - interval '30 days') as runs_30d,
      coalesce(sum(p.extracted) filter (where p.started_at > now() - interval '30 days'), 0) as extracted_30d,
      coalesce(sum(p.fresh) filter (where p.started_at > now() - interval '30 days'), 0) as new_30d,
      sum(p.cost) filter (where p.started_at > now() - interval '30 days') as cost_30d,
      jsonb_agg(jsonb_build_object('at', p.started_at, 'status', p.status, 'kind', p.run_kind, 'account_id', p.account_id,
        'extracted', p.extracted, 'new', p.fresh, 'truncated', p.truncated, 'cost', round(p.cost, 4)) order by p.n) filter (where p.n <= 10) as recent
    from per_run p group by p.group_key
  ), posts as (
    select s.group_key, count(*) as total, count(*) filter (where s.status in ('saved', 'updated')) as saved
    from public.fb_scraped_posts s where s.group_key is not null group by s.group_key
  )
  select f.group_key, coalesce(p.total, 0), coalesce(p.saved, 0), coalesce(r.runs_30d, 0), coalesce(r.extracted_30d, 0)::bigint,
    coalesce(r.new_30d, 0)::bigint, r.cost_30d, coalesce(r.recent, '[]'::jsonb)
  from public.fb_groups f left join posts p using (group_key) left join runs r using (group_key)
$$;

-- La corrida nace vinculada a su cuenta, en la misma transacción.
create or replace function public.begin_apify_sync_run(p_apify_run_id text, p_event_type text, p_account_id uuid)
returns table (run_id uuid, proceed boolean, reason text)
language plpgsql set search_path = public, pg_temp as $$
#variable_conflict use_column
declare v record;
begin
  if exists (select 1 from public.apify_sync_runs r where r.apify_run_id = p_apify_run_id and r.account_id <> p_account_id) then
    raise exception 'La corrida pertenece a otra cuenta' using errcode = '42501';
  end if;
  select b.run_id, b.proceed, b.reason into v from public.begin_apify_sync_run(p_apify_run_id, p_event_type) b;
  update public.apify_sync_runs r set account_id = p_account_id where r.id = v.run_id and r.account_id is null;
  return query select v.run_id, v.proceed, v.reason;
end $$;

-- Igual que la versión anterior, pero solo reclama solicitudes de esa cuenta.
create or replace function public.resolve_import_request(
  p_apify_run_id text, p_run_started_at timestamptz, p_newer_than text, p_group_urls text[], p_account_id uuid
) returns table (id uuid, kind text, group_key text)
language plpgsql set search_path = public, pg_temp as $$
#variable_conflict use_column
declare v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('resolve_import_request:' || p_apify_run_id, 0));
  select r.id into v_id from public.import_requests r where r.apify_run_id = p_apify_run_id;
  if v_id is null then
    update public.import_requests r set apify_run_id = p_apify_run_id, status = 'linked', account_id = p_account_id
     where r.id = (
       select q.id from public.import_requests q
        where q.status = 'launching' and q.apify_run_id is null
          and (q.account_id = p_account_id or q.account_id is null)
          and q.created_at between p_run_started_at - interval '3 minutes' and p_run_started_at + interval '30 seconds'
          and (q.requested_input ->> 'onlyPostsNewerThan') is not distinct from p_newer_than
          and (q.kind = 'manual' or (q.requested_input -> 'startUrls' -> 0 ->> 'url') = any (p_group_urls))
        order by q.created_at limit 1 for update skip locked)
    returning r.id into v_id;
  end if;
  return query select r.id, r.kind, r.group_key from public.import_requests r where r.id = v_id;
end $$;

-- ¿La recuperación pedida sigue haciendo falta? Se pregunta con el bloqueo de
-- operaciones tomado, justo antes de pagarla.
create or replace function public.recovery_still_needed(p_request_id uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from public.import_requests q
    join public.fb_group_checkpoints c on c.group_key = q.group_key and c.needs_recovery and not c.recovery_blocked
    where q.id = p_request_id and q.kind = 'recovery' and q.status = 'launching' and q.apify_run_id is null
      -- Una corrida posterior a la solicitud ya leyó ese grupo.
      and coalesce(c.last_success_at, '-infinity') <= q.created_at
      and exists (select 1 from public.fb_groups g where g.group_key = q.group_key and g.status = 'active' and g.deleted_at is null)
      and not exists (select 1 from public.import_requests o where o.id <> q.id and o.kind = 'recovery' and o.group_key = q.group_key
        and o.status in ('launching', 'linked') and o.completed_at is null and o.created_at > now() - interval '2 hours'))
$$;

-- ------------------------------------------------------------
-- 4. Cambio de cuenta con cerco: exige tener el bloqueo vigente y que la activa
-- siga siendo la que se comprobó. Un proceso rezagado no puede cambiarla.
-- ------------------------------------------------------------
create or replace function public.switch_apify_account(p_id uuid, p_from uuid, p_lock text, p_holder text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.apify_sync_locks l
   where l.name = p_lock and l.holder = p_holder and l.expires_at > clock_timestamp() for update;
  if not found then raise exception 'Se perdió el bloqueo de la operación' using errcode = '55P03'; end if;
  if p_from is distinct from (select a.id from public.apify_accounts a where a.is_active) then
    raise exception 'La cuenta activa cambió durante la operación' using errcode = '40001';
  end if;
  perform public.activate_apify_account(p_id);
end $$;

-- ------------------------------------------------------------
-- Seguridad: sin acceso para clientes.
-- ------------------------------------------------------------
alter table public.apify_extraction_config enable row level security;
revoke all on public.apify_extraction_config from public, anon, authenticated;
grant select, insert, update on public.apify_extraction_config to service_role;
alter table public.fb_groups enable row level security;
revoke all on public.fb_groups from public, anon, authenticated;
grant select, insert, update on public.fb_groups to service_role;

do $$
declare fn text;
begin
  foreach fn in array array[
    'valid_apify_extraction_input(jsonb)',
    'bump_apify_extraction_config()',
    'fb_groups_before_write()',
    'fb_groups_touch_config()',
    'init_apify_extraction(jsonb,jsonb)',
    'fb_group_history()',
    'begin_apify_sync_run(text,text,uuid)',
    'resolve_import_request(text,timestamptz,text,text[],uuid)',
    'recovery_still_needed(uuid)',
    'switch_apify_account(uuid,uuid,text,text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end $$;

notify pgrst, 'reload schema';
