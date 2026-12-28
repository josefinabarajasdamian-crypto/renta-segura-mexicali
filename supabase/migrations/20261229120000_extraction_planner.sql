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
-- La hora del plan es la de Mexicali, sin importar la zona del antiguo horario de Apify
-- (que queda guardada en initial_state).
update public.apify_extraction_config set timezone = 'America/Tijuana' where timezone <> 'America/Tijuana';
alter table public.apify_extraction_config add column if not exists app_url text check (app_url ~ '^https://');
-- La versión indica si la Task está al día: encender el plan o cambiar su hora no
-- la afecta, así que esas columnas no la suben. fb_groups avisa por updated_at.
create or replace trigger apify_extraction_config_version
  before update of actor_id, input, task_options, cron, timezone, default_budget_usd, restored_at, updated_at on public.apify_extraction_config
  for each row execute function public.bump_apify_extraction_config();
-- 1 baja, 2 normal, 3 alta.
alter table public.fb_groups add column if not exists priority smallint not null default 2 check (priority between 1 and 3);

-- 2. Un plan por día -----------------------------------------------------------
create table if not exists public.extraction_plans (
  id uuid primary key default gen_random_uuid(),
  plan_date date not null unique,
  account_id uuid references public.apify_accounts (id),
  status text not null default 'running' check (status in ('running', 'done', 'stopped')),
  -- Presupuesto del día y por qué se repartió así.
  budget jsonb not null default '{}'::jsonb,
  decisions jsonb not null default '[]'::jsonb,
  -- Lotes pedidos: [{groups, limit, window}]. Su avance está en import_requests.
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

-- Barrera de pausa: aunque el código fallara, con la extracción en pausa la base no
-- deja registrar un lanzamiento automático, y nada se paga sin registrarlo antes.
-- El bloqueo de fila ordena la pausa y el lanzamiento: gana la que llegó primero.
create or replace function public.guard_paused_extraction() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.kind <> 'manual' and new.status = 'launching' and not coalesce((select c.planner_enabled from public.apify_extraction_config c for share), false) then
    raise exception 'La extracción está en pausa' using errcode = '55000';
  end if;
  return new;
end $$;
create or replace trigger import_requests_guard_paused before insert on public.import_requests
  for each row execute function public.guard_paused_extraction();

-- Reserva de crédito: max_cost_usd cuenta como gastado hasta settled_at, que solo se
-- marca cuando el cargo quedó conciliado con el consumo de la cuenta (ledger.ts).
alter table public.import_requests add column if not exists cost_usd numeric check (cost_usd >= 0);
alter table public.import_requests add column if not exists cost_since timestamptz;
-- Consumo ajeno a corridas al reservar: no debe confundirse con el cargo de la corrida.
alter table public.import_requests add column if not exists other_usage_usd numeric;
alter table public.import_requests add column if not exists usage_usd numeric;
alter table public.import_requests add column if not exists settled_at timestamptz;
-- Las anteriores a las reservas no autorizaron ningún costo.
update public.import_requests set settled_at = now() where settled_at is null and max_cost_usd is null;
create index if not exists import_requests_open_idx on public.import_requests (account_id) where settled_at is null;

-- 3. Rendimiento: cuánto aporta cada grupo al catálogo ---------------------------
-- Útil = propiedad NUEVA que sigue en el catálogo: cuenta una sola vez, para el
-- grupo y la publicación que la trajeron primero. score_* pesa más lo reciente.
create or replace function public.fb_group_performance(p_days integer)
returns table (group_key text, extracted bigint, unique_posts bigint, repeated bigint, duplicates bigint, cross_duplicates bigint, useful bigint,
  demands bigint, zones bigint, freshness_hours numeric, posts_per_day numeric, last_run_at timestamptz, cost_usd numeric,
  score_useful numeric, score_extracted numeric)
language sql stable set search_path = '' as $$
  with posts as (
    select s.group_key, s.status, s.target_table, s.posted_at, s.first_seen_run, s.first_seen_at, lower(btrim(p.zone)) as zone,
      power(0.5, extract(epoch from now() - s.first_seen_at) / (14 * 86400)) as weight,
      case when row_number() over (partition by p.id order by s.first_seen_at, s.id) = 1 then p.id end as property_id,
      (select o.group_key from public.fb_scraped_posts o where o.id = s.duplicate_of) as twin_group
    from public.fb_scraped_posts s
    left join public.properties p on s.target_table = 'properties' and p.id = s.target_id
    where s.first_seen_at > now() - make_interval(days => p_days)
  ), per_group as (
    select group_key, count(*) as n, count(*) filter (where status = 'duplicate') as dup,
      count(*) filter (where twin_group is not null and twin_group <> group_key) as cross_dup,
      count(property_id) as useful, count(*) filter (where status in ('saved', 'updated') and target_table = 'demands') as demands,
      count(distinct zone) filter (where property_id is not null and zone <> '') as zones,
      percentile_cont(0.5) within group (order by extract(epoch from first_seen_at - posted_at) / 3600) filter (where property_id is not null) as fresh,
      sum(weight) as w_n, coalesce(sum(weight) filter (where property_id is not null), 0) as w_useful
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
      sum(case when r.posts_extracted > 0 then r.cost_usd * (g ->> 'extracted')::numeric / r.posts_extracted end) as cost,
      sum((g ->> 'extracted')::numeric * power(0.5, extract(epoch from now() - r.started_at) / (14 * 86400))) as w_extracted
    from public.apify_sync_runs r cross join lateral jsonb_array_elements(r.group_stats) g
    where r.started_at > now() - make_interval(days => p_days) group by 1
  )
  select f.group_key, greatest(coalesce(r.extracted, 0), coalesce(p.n, 0))::bigint, coalesce(p.n, 0), coalesce(r.repeated, 0)::bigint, coalesce(p.dup, 0),
    coalesce(p.cross_dup, 0), coalesce(p.useful, 0), coalesce(p.demands, 0), coalesce(p.zones, 0), round(p.fresh::numeric, 1), round(d.per_day, 1), c.last_success_at, r.cost,
    round(coalesce(p.w_useful, 0)::numeric, 4), round(greatest(coalesce(r.w_extracted, 0), coalesce(p.w_n, 0))::numeric, 4)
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
  used_at timestamptz,
  -- 'prueba' comprueba la comunicación y no puede hacer nada más.
  purpose text not null default 'trabajo' check (purpose in ('trabajo', 'prueba')),
  request_id bigint
);

-- Para qué sirve el pase, o null si no es válido. Se quema al preguntar.
create or replace function public.consume_extraction_tick(p_token text) returns text
language plpgsql set search_path = '' as $$
declare v_purpose text;
begin
  update public.extraction_ticks set used_at = now()
  where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex') and used_at is null and created_at > now() - interval '10 minutes'
  returning purpose into v_purpose;
  return v_purpose;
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

-- Emite un pase y llama a la app. Es el mismo camino para trabajar y para probar.
create or replace function public.send_extraction_tick(p_url text, p_purpose text) returns void
language plpgsql set search_path = '' as $$
declare v_token text := gen_random_uuid()::text || gen_random_uuid()::text; v_hash text; v_request bigint;
begin
  v_hash := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  delete from public.extraction_ticks where created_at < now() - interval '2 days';
  insert into public.extraction_ticks (token_hash, purpose) values (v_hash, p_purpose);
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 60000)' into v_request
    using p_url || '/api/cron/extraction', jsonb_build_object('token', v_token), '{"Content-Type": "application/json"}'::jsonb;
  update public.extraction_ticks set request_id = v_request where token_hash = v_hash;
end $$;

create or replace function public.fire_extraction_tick() returns text
language plpgsql security definer set search_path = '' as $$
declare v_reason text := public.extraction_tick_reason();
begin
  if v_reason is null then return null; end if;
  if to_regnamespace('net') is null then return 'falta pg_net'; end if;
  perform public.send_extraction_tick((select app_url from public.apify_extraction_config), 'trabajo');
  return v_reason;
end $$;

-- Prueba real de punta a punta: Supabase Cron ejecuta en el siguiente minuto un
-- trabajo que se borra solo y llama a la app con un pase de 'prueba'. Funciona en
-- pausa y no toca Apify.
create or replace function public.fire_extraction_clock_test(p_url text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  execute $q$select cron.unschedule('renta-segura-prueba')$q$;
  perform public.send_extraction_tick(p_url, 'prueba');
end $$;

create or replace function public.request_extraction_clock_test(p_url text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_url is null or p_url !~ '^https://[A-Za-z0-9.-]+$' then raise exception 'Dirección no válida' using errcode = '22023'; end if;
  if to_regclass('cron.job') is null or to_regnamespace('net') is null then raise exception 'pg_cron o pg_net no están instalados' using errcode = '55000'; end if;
  execute $q$select cron.schedule('renta-segura-prueba', '* * * * *', $1)$q$ using format('select public.fire_extraction_clock_test(%L)', p_url);
end $$;

-- Estado del reloj y de la última prueba, para el diagnóstico del panel.
create or replace function public.extraction_clock_status() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_job boolean := false; v_waiting boolean := false; v_code integer; v_test public.extraction_ticks;
begin
  if to_regclass('cron.job') is not null then
    execute $q$select coalesce(bool_or(jobname = 'renta-segura-extraccion' and active), false), coalesce(bool_or(jobname = 'renta-segura-prueba'), false) from cron.job$q$ into v_job, v_waiting;
  end if;
  select * into v_test from public.extraction_ticks where purpose = 'prueba' order by created_at desc limit 1;
  if v_test.request_id is not null and to_regclass('net._http_response') is not null then
    execute 'select status_code from net._http_response where id = $1' into v_code using v_test.request_id;
  end if;
  return jsonb_build_object('job', v_job, 'net', to_regnamespace('net') is not null,
    'last_tick', (select max(created_at) from public.extraction_ticks where purpose = 'trabajo'),
    'last_used', (select max(used_at) from public.extraction_ticks where purpose = 'trabajo'),
    'test', jsonb_build_object('waiting', v_waiting, 'sent', v_test.created_at, 'answered', v_test.used_at, 'http', v_code));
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
  foreach fn in array array['fb_group_performance(integer)', 'consume_extraction_tick(text)', 'extraction_tick_reason()', 'extraction_clock_status()',
    'request_extraction_clock_test(text)', 'guard_paused_extraction()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
  -- Solo el propio reloj puede emitir pases.
  revoke all on function public.fire_extraction_tick(), public.fire_extraction_clock_test(text), public.send_extraction_tick(text, text) from public, anon, authenticated, service_role;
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
