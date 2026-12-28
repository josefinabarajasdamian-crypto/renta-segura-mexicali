-- ============================================================
-- Renta Segura — Planificador central de la extracción.
-- Requiere 20261228120000_apify_provisioning.sql. Idempotente y aditiva.
--
-- El reloj es Supabase Cron: cada hora pregunta si hay algo que hacer y solo
-- entonces llama a la app, con un pase de un solo uso. No hay claves fijas.
-- ============================================================
do $$ begin
  if to_regclass('public.apify_extraction_config') is null then
    raise exception 'Falta aplicar 20261228120000_apify_provisioning.sql';
  end if;
end $$;

-- 1. Reglas del planificador -------------------------------------------------
alter table public.apify_extraction_config add column if not exists planner_enabled boolean not null default false;
alter table public.apify_extraction_config add column if not exists run_hour smallint not null default 7 check (run_hour between 0 and 23);
alter table public.apify_extraction_config add column if not exists exploration_share numeric not null default 0.15 check (exploration_share between 0 and 0.5);
alter table public.apify_extraction_config add column if not exists recovery_share numeric not null default 0.10 check (recovery_share between 0 and 0.5);
-- Costo propio por publicación (clasificación y fotos). 0 en los planes gratuitos de Gemini y Supabase.
alter table public.apify_extraction_config add column if not exists overhead_usd_per_post numeric not null default 0 check (overhead_usd_per_post >= 0);
alter table public.apify_extraction_config add column if not exists app_url text check (app_url ~ '^https://');
-- La versión indica si la Task está al día: encender el plan o cambiar su hora no
-- la afecta. Cualquier otro cambio, incluido el aviso de fb_groups, sí.
create or replace function public.bump_apify_extraction_config() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.planner_enabled, new.run_hour, new.exploration_share, new.recovery_share, new.overhead_usd_per_post)
     is not distinct from (old.planner_enabled, old.run_hour, old.exploration_share, old.recovery_share, old.overhead_usd_per_post) then
    new.version := old.version + 1;
  end if;
  new.updated_at := now();
  return new;
end $$;
-- 1 baja, 2 normal, 3 alta.
alter table public.fb_groups add column if not exists priority smallint not null default 2 check (priority between 1 and 3);

-- 2. Un plan por día -----------------------------------------------------------
create table if not exists public.extraction_plans (
  id uuid primary key default gen_random_uuid(),
  plan_date date not null unique,
  account_id uuid references public.apify_accounts (id),
  status text not null default 'running' check (status in ('running', 'done', 'stopped', 'skipped')),
  -- Presupuesto del día y por qué se repartió así.
  budget jsonb not null default '{}'::jsonb,
  decisions jsonb not null default '[]'::jsonb,
  -- Lotes: [{groups, limit, window}]. Su avance está en import_requests.
  batches jsonb not null default '[]'::jsonb,
  reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.import_requests drop constraint if exists import_requests_kind_check;
alter table public.import_requests add constraint import_requests_kind_check check (kind in ('manual', 'recovery', 'scheduled'));
alter table public.import_requests add column if not exists plan_id uuid references public.extraction_plans (id);
alter table public.import_requests add column if not exists plan_batch integer;
-- Un lote del plan se paga una sola vez, aunque el proceso muera a la mitad: la
-- solicitud se registra antes de lanzar y la base impide una segunda.
create unique index if not exists import_requests_plan_batch_unique on public.import_requests (plan_id, plan_batch) where plan_id is not null;

-- 3. Rendimiento: cuánto aporta cada grupo al catálogo ---------------------------
-- Útil = propiedad guardada que sigue en el catálogo.
create or replace function public.fb_group_performance(p_days integer)
returns table (group_key text, extracted bigint, unique_posts bigint, repeated bigint, duplicates bigint, cross_duplicates bigint, useful bigint,
  demands bigint, zones bigint, freshness_hours numeric, posts_per_day numeric, last_run_at timestamptz, cost_usd numeric)
language sql stable set search_path = '' as $$
  with posts as (
    select s.group_key, s.status, s.target_table, s.posted_at, s.first_seen_run, s.first_seen_at, p.id as property_id, lower(btrim(p.zone)) as zone,
      (select o.group_key from public.fb_scraped_posts o where o.id = s.duplicate_of) as twin_group
    from public.fb_scraped_posts s
    left join public.properties p on s.target_table = 'properties' and p.id = s.target_id
    where s.first_seen_at > now() - make_interval(days => p_days)
  ), per_group as (
    select group_key, count(*) as n, count(*) filter (where status = 'duplicate') as dup,
      count(*) filter (where twin_group is not null and twin_group <> group_key) as cross_dup,
      count(property_id) as useful, count(*) filter (where status in ('saved', 'updated') and target_table = 'demands') as demands,
      count(distinct zone) filter (where property_id is not null and zone <> '') as zones,
      percentile_cont(0.5) within group (order by extract(epoch from first_seen_at - posted_at) / 3600) filter (where property_id is not null) as fresh
    from posts group by group_key
  ), density as (
    -- Ritmo real del grupo: separación entre publicaciones DENTRO de una corrida.
    -- Contar por día subestimaría a un grupo del que solo se toma una muestra.
    select group_key, sum(n - 1) * 86400.0 / nullif(sum(secs), 0) as per_day from (
      select group_key, first_seen_run, count(*) as n, extract(epoch from max(posted_at) - min(posted_at)) as secs
      from posts where posted_at is not null and first_seen_run is not null group by 1, 2 having count(*) >= 3) d
    group by group_key
  ), runs as (
    select g ->> 'group_key' as group_key, sum((g ->> 'extracted')::bigint) as extracted, sum((g ->> 'extracted')::bigint - (g ->> 'new')::bigint) as repeated,
      sum(case when r.posts_extracted > 0 then r.cost_usd * (g ->> 'extracted')::numeric / r.posts_extracted end) as cost
    from public.apify_sync_runs r cross join lateral jsonb_array_elements(r.group_stats) g
    where r.started_at > now() - make_interval(days => p_days) group by 1
  )
  select f.group_key, greatest(coalesce(r.extracted, 0), coalesce(p.n, 0))::bigint, coalesce(p.n, 0), coalesce(r.repeated, 0)::bigint, coalesce(p.dup, 0),
    coalesce(p.cross_dup, 0), coalesce(p.useful, 0), coalesce(p.demands, 0), coalesce(p.zones, 0), round(p.fresh::numeric, 1), round(d.per_day, 1), c.last_success_at, r.cost
  from public.fb_groups f
  left join per_group p using (group_key) left join density d using (group_key) left join runs r using (group_key)
  left join public.fb_group_checkpoints c using (group_key)
  where f.deleted_at is null
$$;

-- 4. Reloj --------------------------------------------------------------------
-- Pases de un solo uso: la base guarda solo su huella y vencen en 10 minutos.
create table if not exists public.extraction_ticks (
  token_hash text primary key,
  created_at timestamptz not null default now(),
  used_at timestamptz
);

create or replace function public.consume_extraction_tick(p_token text) returns boolean
language plpgsql set search_path = '' as $$
begin
  update public.extraction_ticks set used_at = now()
  where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') and used_at is null and created_at > now() - interval '10 minutes';
  return found;
end $$;

-- ¿Hay algo que hacer ahora? Falta el plan de hoy, o quedó sin terminar, o hay
-- publicaciones ya pagadas sin clasificar.
create or replace function public.extraction_tick_reason() returns text
language sql stable set search_path = '' as $$
  select case
    when not c.planner_enabled or c.app_url is null then null
    when extract(hour from now() at time zone c.timezone) >= c.run_hour
      and not exists (select 1 from public.extraction_plans p where p.plan_date = (now() at time zone c.timezone)::date and p.status <> 'running') then 'plan'
    when exists (select 1 from public.fb_scraped_posts s where s.status = 'pending' and coalesce(s.next_attempt_at, '-infinity') <= now()) then 'cola'
  end from public.apify_extraction_config c
$$;

create or replace function public.fire_extraction_tick() returns text
language plpgsql security definer set search_path = '' as $$
declare v_reason text := public.extraction_tick_reason(); v_token text; v_url text;
begin
  delete from public.extraction_ticks where created_at < now() - interval '2 days';
  if v_reason is null then return null; end if;
  if to_regnamespace('net') is null then return 'falta pg_net'; end if;
  v_token := gen_random_uuid()::text || gen_random_uuid()::text;
  insert into public.extraction_ticks (token_hash) values (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'));
  select app_url into v_url from public.apify_extraction_config;
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 60000)'
    using v_url || '/api/cron/extraction', jsonb_build_object('token', v_token), '{"Content-Type": "application/json"}'::jsonb;
  return v_reason;
end $$;

-- Estado del reloj, para el diagnóstico del panel.
create or replace function public.extraction_clock_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_job boolean := false;
begin
  if to_regclass('cron.job') is not null then
    execute $q$select exists (select 1 from cron.job where jobname = 'renta-segura-extraccion' and active)$q$ into v_job;
  end if;
  return jsonb_build_object('job', v_job, 'net', to_regnamespace('net') is not null,
    'last_tick', (select max(created_at) from public.extraction_ticks), 'last_used', (select max(used_at) from public.extraction_ticks));
end $$;

-- 5. Seguridad ------------------------------------------------------------------
alter table public.extraction_plans enable row level security;
alter table public.extraction_ticks enable row level security;
revoke all on public.extraction_plans, public.extraction_ticks from public, anon, authenticated;
grant select, insert, update on public.extraction_plans to service_role;
grant select, update on public.extraction_ticks to service_role;
do $$
declare fn text;
begin
  foreach fn in array array['fb_group_performance(integer)', 'consume_extraction_tick(text)', 'extraction_tick_reason()', 'extraction_clock_status()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  -- Solo el propio reloj puede emitir pases.
  revoke all on function public.fire_extraction_tick() from public, anon, authenticated, service_role;
end $$;

-- 6. Programación: cada hora, al minuto 7. Sin nada que hacer no llama a nadie.
do $$ begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') and exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_cron;
    create extension if not exists pg_net;
    perform cron.schedule('renta-segura-extraccion', '7 * * * *', 'select public.fire_extraction_tick()');
  else
    raise notice 'pg_cron o pg_net no están disponibles: el planificador solo correrá desde el panel.';
  end if;
end $$;

notify pgrst, 'reload schema';
