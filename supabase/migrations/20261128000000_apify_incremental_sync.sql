-- ============================================================
-- Renta Segura — Extracción incremental de Apify (feature/apify-incremental-sync)
-- Ejecutar UNA vez en: Supabase Dashboard → SQL Editor → New query.
-- Idempotente: se puede volver a ejecutar sin efectos secundarios.
-- Reversión NO destructiva: docs/operacion/respaldo-y-reversion.md
-- (el script destructivo vive fuera de migrations/: supabase/manual/).
--
-- Todas las tablas nuevas tienen RLS activado y solo una política de
-- LECTURA para el operador (admin_emails()). Escrituras: solo service_role
-- (webhook). Las funciones RPC se revocan para anon/authenticated: si no,
-- PostgREST las expondría públicamente con la anon key.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Vincular cada extracción manual con su corrida de Apify.
-- Antes el webhook asumía que CUALQUIER corrida pertenecía a la última
-- solicitud manual de las últimas 2 h (y recortaba por su fecha "Hasta"):
-- con corridas programadas eso descartaba publicaciones nuevas.
-- ------------------------------------------------------------
-- Cada solicitud se registra ANTES de lanzar la corrida (status
-- 'launching') y se vincula después; si el webhook llega antes que el
-- vínculo, resolve_import_request la reclama por su input exacto.
alter table public.import_requests add column if not exists apify_run_id text;
alter table public.import_requests add column if not exists kind text not null default 'manual';
alter table public.import_requests add column if not exists status text not null default 'linked';
alter table public.import_requests add column if not exists group_key text;
alter table public.import_requests add column if not exists requested_input jsonb;
alter table public.import_requests add column if not exists completed_at timestamptz;
do $$ begin
  alter table public.import_requests add constraint import_requests_kind_check check (kind in ('manual', 'recovery'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.import_requests add constraint import_requests_status_check
    check (status in ('launching', 'linked', 'failed', 'abandoned'));
exception when duplicate_object then null; end $$;
create unique index if not exists import_requests_apify_run_id_unique
  on public.import_requests (apify_run_id) where apify_run_id is not null;
create index if not exists import_requests_launching_idx
  on public.import_requests (created_at) where status = 'launching';
create index if not exists import_requests_recovery_idx
  on public.import_requests (group_key, created_at desc) where kind = 'recovery';

-- Idempotencia anuncio ↔ cola: si el proceso muere entre guardar la
-- propiedad/solicitud y confirmar la cola, el reintento encuentra el
-- registro por esta clave en vez de duplicarlo (y sin gastar Gemini).
alter table public.properties add column if not exists source_post_key text;
alter table public.demands add column if not exists source_post_key text;
create unique index if not exists properties_source_post_key_unique
  on public.properties (source_post_key) where source_post_key is not null;
create unique index if not exists demands_source_post_key_unique
  on public.demands (source_post_key) where source_post_key is not null;

-- ------------------------------------------------------------
-- 2. Historial de corridas (una fila por corrida de Apify; idempotencia
-- del webhook vía UNIQUE(apify_run_id)).
-- ------------------------------------------------------------
create table if not exists public.apify_sync_runs (
  id uuid primary key default gen_random_uuid(),
  apify_run_id text not null unique,
  event_type text,
  apify_status text,
  run_kind text not null default 'scheduled' check (run_kind in ('scheduled', 'manual', 'recovery')),
  status text not null default 'running'
    check (status in ('running', 'succeeded', 'partial', 'failed', 'skipped')),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  duration_ms integer,
  webhook_deliveries integer not null default 1,
  groups_processed integer not null default 0,
  posts_extracted integer not null default 0,
  posts_new integer not null default 0,
  posts_duplicate integer not null default 0,
  posts_updated integer not null default 0,
  posts_discarded integer not null default 0,
  posts_saved integer not null default 0,
  posts_failed integer not null default 0,
  gemini_requests integer not null default 0,
  posts_claimed integer not null default 0,
  posts_processed integer not null default 0,
  posts_deferred integer not null default 0,
  processing_ms integer not null default 0,
  truncated_groups integer not null default 0,
  recovery_launched integer not null default 0,
  alerts text[] not null default '{}',
  backlog_pending integer,
  checkpoint_advanced boolean not null default false,
  processing_skipped_reason text,
  error_messages text[] not null default '{}'
);
create index if not exists apify_sync_runs_started_at_idx on public.apify_sync_runs (started_at desc);

-- ------------------------------------------------------------
-- 3. Punto de control por grupo de Facebook.
-- ------------------------------------------------------------
create table if not exists public.fb_group_checkpoints (
  group_key text primary key,
  group_url text,
  group_title text,
  last_success_at timestamptz,
  newest_post_at timestamptz,
  newest_post_id text,
  -- Checkpoint EFECTIVO: todo lo publicado hasta aquí ya se ingirió.
  -- Solo avanza con una corrida completa (SUCCEEDED, sin tope de
  -- resultsLimit) cuya ventana se solapa con él.
  covered_until timestamptz,
  needs_recovery boolean not null default false,
  recovery_from timestamptz,
  recovery_attempts integer not null default 0,
  recovery_blocked boolean not null default false,
  last_truncated_at timestamptz,
  status text not null default 'pending' check (status in ('pending', 'ok', 'error')),
  consecutive_errors integer not null default 0,
  last_error text,
  last_run_id uuid references public.apify_sync_runs (id) on delete set null,
  updated_at timestamptz not null default now()
);

-- ------------------------------------------------------------
-- 4. Cola de publicaciones extraídas. La deduplicación ocurre AQUÍ, antes
-- de Gemini. dedup_key = 'fb:<id de Facebook>' (o URL canónica / huella
-- si el actor no trae id).
-- ------------------------------------------------------------
create table if not exists public.fb_scraped_posts (
  id uuid primary key default gen_random_uuid(),
  dedup_key text not null unique,
  fb_post_id text,
  canonical_url text,
  fingerprint text,
  content_hash text not null,
  group_key text,
  author_id text,
  posted_at timestamptz,
  raw jsonb not null,
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'saved', 'updated', 'ignored', 'duplicate', 'error', 'needs_manual_review')),
  is_update boolean not null default false,
  attempts integer not null default 0,
  last_error text,
  next_attempt_at timestamptz,
  claimed_by text,
  claimed_at timestamptz,
  duplicate_of uuid references public.fb_scraped_posts (id) on delete set null,
  target_table text check (target_table in ('properties', 'demands')),
  target_id uuid,
  import_batch_id uuid references public.import_requests (id) on delete set null,
  first_seen_run uuid references public.apify_sync_runs (id) on delete set null,
  last_seen_run uuid references public.apify_sync_runs (id) on delete set null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  content_changed_at timestamptz,
  processed_at timestamptz,
  raw_purged_at timestamptz
);
create unique index if not exists fb_scraped_posts_fb_post_id_unique
  on public.fb_scraped_posts (fb_post_id) where fb_post_id is not null;
create index if not exists fb_scraped_posts_canonical_url_idx
  on public.fb_scraped_posts (canonical_url) where canonical_url is not null;
create index if not exists fb_scraped_posts_fingerprint_idx
  on public.fb_scraped_posts (fingerprint) where fingerprint is not null;
create index if not exists fb_scraped_posts_queue_idx
  on public.fb_scraped_posts (posted_at desc nulls last) where status in ('pending', 'processing');
create index if not exists fb_scraped_posts_group_idx
  on public.fb_scraped_posts (group_key, posted_at desc);

-- ------------------------------------------------------------
-- 5. Bloqueo con expiración (lease). Un holder caído libera solo al vencer.
-- ------------------------------------------------------------
create table if not exists public.apify_sync_locks (
  name text primary key,
  holder text not null,
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- ============================================================
-- Funciones (RPC solo para service_role)
-- ============================================================

-- Registra la entrega del webhook. proceed=false si la corrida ya se
-- completó o hay otra entrega procesándola ahora mismo.
create or replace function public.begin_apify_sync_run(p_apify_run_id text, p_event_type text)
returns table (run_id uuid, proceed boolean, reason text)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_status text;
  v_started timestamptz;
  v_inserted boolean;
begin
  insert into public.apify_sync_runs as r (apify_run_id, event_type)
  values (p_apify_run_id, p_event_type)
  on conflict (apify_run_id) do update
    set webhook_deliveries = r.webhook_deliveries + 1,
        event_type = coalesce(excluded.event_type, r.event_type)
  returning r.id, r.status, r.started_at, (r.xmax = 0)
  into v_id, v_status, v_started, v_inserted;

  if v_inserted then
    return query select v_id, true, 'new'::text;
  elsif v_status in ('succeeded', 'skipped') then
    return query select v_id, false, 'already_processed'::text;
  elsif v_status = 'running' and v_started > now() - interval '3 minutes' then
    return query select v_id, false, 'in_progress'::text;
  else
    update public.apify_sync_runs
       set status = 'running', started_at = now(), finished_at = null
     where id = v_id;
    return query select v_id, true, 'retry'::text;
  end if;
end;
$$;

create or replace function public.acquire_apify_sync_lock(p_name text, p_holder text, p_ttl_seconds integer)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  insert into public.apify_sync_locks as l (name, holder, acquired_at, expires_at)
  values (p_name, p_holder, clock_timestamp(), clock_timestamp() + make_interval(secs => p_ttl_seconds))
  on conflict (name) do update
    set holder = excluded.holder, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at
    where l.expires_at < clock_timestamp() or l.holder = excluded.holder;
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

create or replace function public.release_apify_sync_lock(p_name text, p_holder text)
returns boolean
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  delete from public.apify_sync_locks where name = p_name and holder = p_holder;
  get diagnostics n = row_count;
  return n > 0;
end;
$$;

-- Ingesta atómica y concurrente-segura. Por cada post devuelve:
--   new       → no existía (pendiente de clasificar)
--   updated   → existía y su contenido relevante cambió (vuelve a la cola)
--   unchanged → existía sin cambios (se omite; no toca Gemini)
create or replace function public.ingest_fb_scraped_posts(p_run_id uuid, p_posts jsonb)
returns table (dedup_key text, action text, post_id uuid)
language plpgsql
set search_path = public, pg_temp
as $$
begin
  return query
  with parsed as (
    select x.*,
           coalesce(
             (select s.dedup_key from public.fb_scraped_posts s
               where x.fb_post_id is not null and s.fb_post_id = x.fb_post_id limit 1),
             (select s.dedup_key from public.fb_scraped_posts s
               where x.canonical_url is not null and s.canonical_url = x.canonical_url limit 1),
             x.dedup_key
           ) as eff_key
      from jsonb_to_recordset(p_posts) as x (
        dedup_key text, fb_post_id text, canonical_url text, fingerprint text, content_hash text,
        group_key text, author_id text, posted_at timestamptz, raw jsonb, import_batch_id uuid
      )
  ),
  input as (
    select distinct on (p.eff_key) p.*
      from parsed p
     order by p.eff_key, p.posted_at desc nulls last
  ),
  up as (
    insert into public.fb_scraped_posts as s (
      dedup_key, fb_post_id, canonical_url, fingerprint, content_hash,
      group_key, author_id, posted_at, raw, import_batch_id, first_seen_run, last_seen_run
    )
    select i.eff_key, i.fb_post_id, i.canonical_url, i.fingerprint, i.content_hash,
           i.group_key, i.author_id, i.posted_at, i.raw, i.import_batch_id, p_run_id, p_run_id
      from input i
    on conflict on constraint fb_scraped_posts_dedup_key_key do update set
      last_seen_run = excluded.last_seen_run,
      last_seen_at = now(),
      fb_post_id = coalesce(s.fb_post_id, excluded.fb_post_id),
      canonical_url = coalesce(s.canonical_url, excluded.canonical_url),
      group_key = coalesce(s.group_key, excluded.group_key),
      import_batch_id = coalesce(s.import_batch_id, excluded.import_batch_id),
      posted_at = coalesce(s.posted_at, excluded.posted_at),
      raw = case when s.content_hash <> excluded.content_hash then excluded.raw else s.raw end,
      fingerprint = case when s.content_hash <> excluded.content_hash then excluded.fingerprint else s.fingerprint end,
      content_changed_at = case when s.content_hash <> excluded.content_hash then now() else s.content_changed_at end,
      is_update = case when s.content_hash <> excluded.content_hash then (s.target_id is not null) else s.is_update end,
      status = case
                 when s.content_hash <> excluded.content_hash and s.status <> 'processing' then 'pending'
                 else s.status
               end,
      attempts = case when s.content_hash <> excluded.content_hash then 0 else s.attempts end,
      next_attempt_at = case when s.content_hash <> excluded.content_hash then null else s.next_attempt_at end,
      content_hash = excluded.content_hash
    returning s.dedup_key, s.id, (s.xmax = 0) as inserted, (s.content_changed_at = now()) as changed
  )
  select up.dedup_key,
         case when up.inserted then 'new' when up.changed then 'updated' else 'unchanged' end,
         up.id
    from up;
end;
$$;

-- Toma (con SKIP LOCKED) publicaciones pendientes; recupera las que
-- quedaron 'processing' de una ejecución abandonada.
-- (drop: el tipo de retorno no se puede cambiar con create or replace)
drop function if exists public.claim_fb_scraped_posts(text, integer, integer);
create or replace function public.claim_fb_scraped_posts(p_holder text, p_limit integer, p_stale_seconds integer)
returns table (
  id uuid, raw jsonb, content_hash text, fingerprint text, is_update boolean,
  target_table text, target_id uuid, attempts integer, group_key text, import_batch_id uuid, dedup_key text
)
language plpgsql
set search_path = public, pg_temp
as $$
begin
  return query
  update public.fb_scraped_posts s
     set status = 'processing', claimed_by = p_holder, claimed_at = now()
   where s.id in (
     select q.id from public.fb_scraped_posts q
      where (q.status = 'pending' and (q.next_attempt_at is null or q.next_attempt_at <= now()))
         or (q.status = 'processing' and q.claimed_at < now() - make_interval(secs => p_stale_seconds))
      order by q.posted_at desc nulls last
      limit p_limit
      for update skip locked
   )
  returning s.id, s.raw, s.content_hash, s.fingerprint, s.is_update,
            s.target_table, s.target_id, s.attempts, s.group_key, s.import_batch_id, s.dedup_key;
end;
$$;

-- Cierra lo que se tomó. Si el contenido cambió mientras se procesaba
-- (content_hash distinto al tomado), vuelve a 'pending' en vez de cerrarse.
-- result: saved | updated | ignored | duplicate | needs_manual_review | deferred | retry
create or replace function public.complete_fb_scraped_posts(p_holder text, p_results jsonb, p_max_attempts integer)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  update public.fb_scraped_posts s set
    status = case
      when s.content_hash is distinct from r.claimed_hash then 'pending'
      when r.result = 'deferred' then 'pending'
      when r.result = 'retry' then case when s.attempts + 1 >= p_max_attempts then 'error' else 'pending' end
      else r.result
    end,
    attempts = case when r.result = 'retry' and s.content_hash = r.claimed_hash then s.attempts + 1 else s.attempts end,
    next_attempt_at = case
      when r.result = 'retry' and s.content_hash = r.claimed_hash
        then now() + make_interval(secs => coalesce(r.retry_in_seconds, 60))
      else null
    end,
    last_error = case when r.result = 'retry' then left(r.error, 500) else s.last_error end,
    duplicate_of = coalesce(r.duplicate_of, s.duplicate_of),
    target_table = coalesce(r.target_table, s.target_table),
    target_id = coalesce(r.target_id, s.target_id),
    is_update = case
      -- Cambió mientras se procesaba y ya existe registro destino: la
      -- versión nueva debe ACTUALIZARLO, no crear otro.
      when s.content_hash is distinct from r.claimed_hash then (coalesce(r.target_id, s.target_id) is not null)
      when r.result in ('saved', 'updated', 'ignored', 'duplicate', 'needs_manual_review') then false
      else s.is_update
    end,
    processed_at = case
      when s.content_hash = r.claimed_hash and r.result in ('saved', 'updated', 'ignored', 'duplicate', 'needs_manual_review') then now()
      else s.processed_at
    end,
    claimed_by = null,
    claimed_at = null
  from jsonb_to_recordset(p_results) as r (
    id uuid, claimed_hash text, result text, error text, retry_in_seconds integer,
    duplicate_of uuid, target_table text, target_id uuid
  )
  where s.id = r.id and s.claimed_by = p_holder;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Avanza el punto de control por grupo. Por cada grupo recibe:
--   covered_from: inicio de la ventana de la corrida (null = sin límite)
--   covered_to:   inicio de la corrida (lo que llegue después lo cubre la siguiente)
--   truncated:    la corrida llegó a resultsLimit → la ventana NO quedó completa
--   is_recovery:  corrida de recuperación
-- Reglas:
--   * newest_post_at es informativo y monótono.
--   * covered_until (checkpoint efectivo) solo avanza si NO hubo tope y la
--     ventana se solapa con él (tolerancia 2 min). Si hay hueco o tope, se
--     marca needs_recovery desde covered_until y NO se avanza.
--   * Primera vez: covered_until = covered_to (no se recupera historia
--     anterior a la primera corrida).
create or replace function public.advance_fb_group_checkpoints(p_run_id uuid, p_groups jsonb)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  -- 1. Datos informativos (monótonos) y alta de grupos nuevos.
  insert into public.fb_group_checkpoints as c (
    group_key, group_url, group_title, last_success_at, newest_post_at, newest_post_id,
    status, consecutive_errors, last_error, last_run_id, updated_at
  )
  select g.group_key, g.group_url, g.group_title, now(), g.newest_post_at, g.newest_post_id,
         'ok', 0, null, p_run_id, now()
    from jsonb_to_recordset(p_groups) as g (
      group_key text, group_url text, group_title text, newest_post_at timestamptz, newest_post_id text
    )
  on conflict (group_key) do update set
    group_url = coalesce(excluded.group_url, c.group_url),
    group_title = coalesce(excluded.group_title, c.group_title),
    last_success_at = now(),
    newest_post_id = case
      when excluded.newest_post_at is not null and (c.newest_post_at is null or excluded.newest_post_at > c.newest_post_at)
        then excluded.newest_post_id
      else c.newest_post_id
    end,
    newest_post_at = greatest(c.newest_post_at, excluded.newest_post_at),
    status = 'ok',
    consecutive_errors = 0,
    last_error = null,
    last_run_id = p_run_id,
    updated_at = now();

  -- 2. Checkpoint efectivo. "Base" = covered_until o, si nunca hubo uno
  -- completo, el inicio del hueco pendiente (recovery_from). La ventana de
  -- la corrida "se solapa" si empieza antes de la base (+2 min de tolerancia).
  update public.fb_group_checkpoints c set
    covered_until = case
      when g.truncated then c.covered_until
      when (coalesce(c.covered_until, c.recovery_from) is null or g.covered_from is null or g.covered_from <= coalesce(c.covered_until, c.recovery_from) + interval '2 minutes') then greatest(c.covered_until, g.covered_to)
      else c.covered_until
    end,
    needs_recovery = case
      when g.truncated then true
      when (coalesce(c.covered_until, c.recovery_from) is null or g.covered_from is null or g.covered_from <= coalesce(c.covered_until, c.recovery_from) + interval '2 minutes') then false
      else true
    end,
    recovery_from = case
      when g.truncated then coalesce(c.covered_until, c.recovery_from, g.covered_from)
      when (coalesce(c.covered_until, c.recovery_from) is null or g.covered_from is null or g.covered_from <= coalesce(c.covered_until, c.recovery_from) + interval '2 minutes') then null
      else coalesce(c.recovery_from, c.covered_until)
    end,
    recovery_attempts = case
      when g.truncated and g.is_recovery then c.recovery_attempts + 1
      when g.truncated then c.recovery_attempts
      when (coalesce(c.covered_until, c.recovery_from) is null or g.covered_from is null or g.covered_from <= coalesce(c.covered_until, c.recovery_from) + interval '2 minutes') then 0
      else c.recovery_attempts
    end,
    recovery_blocked = case
      when not g.truncated and (coalesce(c.covered_until, c.recovery_from) is null or g.covered_from is null or g.covered_from <= coalesce(c.covered_until, c.recovery_from) + interval '2 minutes') then false
      else c.recovery_blocked
    end,
    last_truncated_at = case when g.truncated then now() else c.last_truncated_at end
  from jsonb_to_recordset(p_groups) as g (
    group_key text, covered_from timestamptz, covered_to timestamptz, truncated boolean, is_recovery boolean
  )
  where c.group_key = g.group_key;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Marca un grupo como bloqueado para recuperación automática (se agotaron
-- los intentos con el tope de costo): requiere decisión manual.
create or replace function public.block_fb_group_recovery(p_group_key text)
returns void
language sql
set search_path = public, pg_temp
as $$
  update public.fb_group_checkpoints set recovery_blocked = true, updated_at = now() where group_key = p_group_key;
$$;

-- Vincula una corrida con su solicitud (manual o de recuperación). Si el
-- webhook llega antes de que la ruta que lanzó la corrida guarde el
-- apify_run_id, reclama la solicitud 'launching' cuyo input coincide
-- exactamente y cuya hora de creación precede al inicio de la corrida.
create or replace function public.resolve_import_request(
  p_apify_run_id text, p_run_started_at timestamptz, p_newer_than text, p_group_urls text[]
)
returns table (id uuid, kind text, group_key text)
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  -- Serializa por corrida ANTES de consultar o modificar la solicitud: dos
  -- entregas simultáneas del mismo webhook no deben competir. Sin esto, la
  -- perdedora (update ... for update skip locked) no encontraba la fila
  -- que la ganadora tenía bloqueada y devolvía vacío (corrida manual
  -- tratada como programada). Con el lock, la segunda espera al commit de
  -- la primera y ve la solicitud ya vinculada. El lock es por apify_run_id,
  -- así que corridas distintas no se bloquean entre sí (siguen disputándose
  -- solicitudes con skip locked) y no hay orden de locks que pueda cruzarse.
  perform pg_advisory_xact_lock(hashtextextended('resolve_import_request:' || p_apify_run_id, 0));
  select r.id into v_id from public.import_requests r where r.apify_run_id = p_apify_run_id;
  if v_id is null then
    update public.import_requests r
       set apify_run_id = p_apify_run_id, status = 'linked'
     where r.id = (
       select q.id from public.import_requests q
        where q.status = 'launching' and q.apify_run_id is null
          and q.created_at between p_run_started_at - interval '3 minutes' and p_run_started_at + interval '30 seconds'
          and (q.requested_input ->> 'onlyPostsNewerThan') is not distinct from p_newer_than
          and (q.kind = 'manual' or (q.requested_input -> 'startUrls' -> 0 ->> 'url') = any (p_group_urls))
        order by q.created_at
        limit 1
        for update skip locked
     )
    returning r.id into v_id;
  end if;
  return query select r.id, r.kind, r.group_key from public.import_requests r where r.id = v_id;
end;
$$;

-- Política de retención: borra el contenido crudo (texto, nombres,
-- teléfonos, fotos) de publicaciones ya resueltas, conservando solo lo
-- necesario para seguir deduplicando (dedup_key, fb_post_id, URL
-- canónica, huella, content_hash, grupo, fechas y vínculo al registro).
create or replace function public.purge_fb_scraped_posts_raw(p_older_than_days integer)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  if p_older_than_days < 7 then
    raise exception 'p_older_than_days debe ser >= 7';
  end if;
  update public.fb_scraped_posts
     set raw = '{}'::jsonb, author_id = null, last_error = null, raw_purged_at = now()
   where raw_purged_at is null
     and status in ('saved', 'updated', 'ignored', 'duplicate', 'error', 'needs_manual_review')
     and coalesce(processed_at, last_seen_at) < now() - make_interval(days => p_older_than_days);
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Registra un fallo SIN mover el punto de control. p_group_keys null =
-- todos los grupos conocidos (una corrida fallida cubre toda la Task).
create or replace function public.fail_fb_group_checkpoints(p_run_id uuid, p_group_keys text[], p_error text)
returns integer
language plpgsql
set search_path = public, pg_temp
as $$
declare
  n integer;
begin
  if p_group_keys is null then
    update public.fb_group_checkpoints
       set status = 'error', consecutive_errors = consecutive_errors + 1,
           last_error = left(p_error, 500), last_run_id = p_run_id, updated_at = now();
  else
    insert into public.fb_group_checkpoints as c (group_key, status, consecutive_errors, last_error, last_run_id, updated_at)
    select k, 'error', 1, left(p_error, 500), p_run_id, now() from unnest(p_group_keys) as k
    on conflict (group_key) do update set
      status = 'error', consecutive_errors = c.consecutive_errors + 1,
      last_error = excluded.last_error, last_run_id = p_run_id, updated_at = now();
  end if;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- ------------------------------------------------------------
-- Estado del esquema (solo lectura): lo usa /api/health para distinguir
-- "migración pendiente", "permisos incorrectos" y "caché de PostgREST
-- desactualizada" sin ejecutar ninguna función con efectos. No devuelve datos
-- de filas.
-- ------------------------------------------------------------
create or replace function public.apify_sync_schema_status()
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'migration', '20261128000000_apify_incremental_sync',
    'tables', (
      select jsonb_object_agg(t, jsonb_build_object(
        'exists', to_regclass('public.' || t) is not null,
        'rls', coalesce((select c.relrowsecurity from pg_class c where c.oid = to_regclass('public.' || t)), false)))
      from unnest(array['apify_sync_runs', 'fb_group_checkpoints', 'fb_scraped_posts', 'apify_sync_locks']) as t),
    'functions', (
      select jsonb_object_agg(f, jsonb_build_object(
        'exists', to_regprocedure('public.' || f) is not null,
        'service_role', coalesce(
          case when to_regprocedure('public.' || f) is not null and exists (select 1 from pg_roles where rolname = 'service_role')
               then has_function_privilege('service_role', to_regprocedure('public.' || f), 'execute') end, false),
        'client_roles', coalesce(
          case when to_regprocedure('public.' || f) is not null then
            (case when exists (select 1 from pg_roles where rolname = 'anon')
                  then has_function_privilege('anon', to_regprocedure('public.' || f), 'execute') else false end)
            or (case when exists (select 1 from pg_roles where rolname = 'authenticated')
                  then has_function_privilege('authenticated', to_regprocedure('public.' || f), 'execute') else false end)
          end, false)))
      from unnest(array['begin_apify_sync_run(text,text)', 'acquire_apify_sync_lock(text,text,integer)', 'release_apify_sync_lock(text,text)', 'ingest_fb_scraped_posts(uuid,jsonb)', 'claim_fb_scraped_posts(text,integer,integer)', 'complete_fb_scraped_posts(text,jsonb,integer)', 'advance_fb_group_checkpoints(uuid,jsonb)', 'block_fb_group_recovery(text)', 'resolve_import_request(text,timestamptz,text,text[])', 'purge_fb_scraped_posts_raw(integer)', 'fail_fb_group_checkpoints(uuid,text[],text)', 'apify_sync_schema_status()']) as f),
    'indexes', (
      select jsonb_object_agg(i, to_regclass('public.' || i) is not null)
      from unnest(array['import_requests_apify_run_id_unique', 'import_requests_launching_idx', 'import_requests_recovery_idx', 'properties_source_post_key_unique', 'demands_source_post_key_unique', 'apify_sync_runs_started_at_idx', 'fb_scraped_posts_fb_post_id_unique', 'fb_scraped_posts_canonical_url_idx', 'fb_scraped_posts_fingerprint_idx', 'fb_scraped_posts_queue_idx', 'fb_scraped_posts_group_idx']) as i)
  )
$$;

-- ============================================================
-- Seguridad: RLS + permisos
-- ============================================================
alter table public.apify_sync_runs enable row level security;
alter table public.fb_group_checkpoints enable row level security;
alter table public.fb_scraped_posts enable row level security;
alter table public.apify_sync_locks enable row level security;

drop policy if exists "apify_sync_runs_admin_select" on public.apify_sync_runs;
create policy "apify_sync_runs_admin_select" on public.apify_sync_runs
  for select to authenticated using (lower(auth.jwt() ->> 'email') = any (public.admin_emails()));

drop policy if exists "fb_group_checkpoints_admin_select" on public.fb_group_checkpoints;
create policy "fb_group_checkpoints_admin_select" on public.fb_group_checkpoints
  for select to authenticated using (lower(auth.jwt() ->> 'email') = any (public.admin_emails()));

-- fb_scraped_posts.raw contiene datos personales (nombres, teléfonos):
-- sin política de lectura para clientes; solo service_role.

do $$
declare
  fn text;
begin
  foreach fn in array array[
    'public.begin_apify_sync_run(text, text)',
    'public.acquire_apify_sync_lock(text, text, integer)',
    'public.release_apify_sync_lock(text, text)',
    'public.ingest_fb_scraped_posts(uuid, jsonb)',
    'public.claim_fb_scraped_posts(text, integer, integer)',
    'public.complete_fb_scraped_posts(text, jsonb, integer)',
    'public.advance_fb_group_checkpoints(uuid, jsonb)',
    'public.block_fb_group_recovery(text)',
    'public.resolve_import_request(text, timestamptz, text, text[])',
    'public.purge_fb_scraped_posts_raw(integer)',
    'public.fail_fb_group_checkpoints(uuid, text[], text)',
    'public.apify_sync_schema_status()'
  ] loop
    execute format('revoke all on function %s from public', fn);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on function %s from anon', fn);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on function %s from authenticated', fn);
    end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', fn);
    end if;
  end loop;
end;
$$;
