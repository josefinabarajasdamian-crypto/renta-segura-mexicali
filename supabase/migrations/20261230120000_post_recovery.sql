-- Aprovechamiento de publicaciones ya pagadas: motivo de cada decisión, bandeja de
-- descartes por revisar, recuperación del historial, avisos en los borradores, freno
-- compartido de Gemini y estadísticas que reflejan lo recuperado.
--
-- Requiere 20261229120000. Idempotente. No reclasifica ni modifica ninguna publicación:
-- recuperar es una acción aparte del operador.
do $$ begin
  if to_regprocedure('public.fb_group_performance(integer)') is null then
    raise exception 'Falta aplicar 20261229120000_extraction_planner.sql';
  end if;
end $$;

-- ------------------------------------------------------------
-- Publicaciones: por qué se decidió y qué fotos se rescataron
-- ------------------------------------------------------------
alter table public.fb_scraped_posts add column if not exists decision jsonb;
alter table public.fb_scraped_posts add column if not exists rescued_images text[];
comment on column public.fb_scraped_posts.decision is 'by, reason, detail, confidence, property_id, version; previous: decisiones anteriores';
create index if not exists fb_scraped_posts_review_idx on public.fb_scraped_posts (first_seen_at desc) where status in ('needs_manual_review', 'error');

-- ------------------------------------------------------------
-- Borradores: avisos para quien revisa
-- ------------------------------------------------------------
alter table public.properties add column if not exists import_flags text[] not null default '{}';
alter table public.properties add column if not exists possible_duplicate_of uuid references public.properties (id) on delete set null;
alter table public.properties add column if not exists image_phashes text[];
create index if not exists properties_image_phashes_idx on public.properties using gin (image_phashes);

-- ------------------------------------------------------------
-- Cola: se agrega 'saturated' y se guarda la decisión
-- ------------------------------------------------------------
create or replace function public.complete_fb_scraped_posts(p_holder text, p_results jsonb, p_max_attempts integer)
returns integer language plpgsql set search_path = public, pg_temp as $$
declare n integer;
begin
  update public.fb_scraped_posts s set
    status = case
      when s.content_hash is distinct from r.claimed_hash then 'pending'
      when r.result in ('deferred', 'saturated') then 'pending'
      when r.result = 'retry' then case when s.attempts + 1 >= p_max_attempts then 'error' else 'pending' end
      else r.result
    end,
    attempts = case when r.result = 'retry' and s.content_hash = r.claimed_hash then s.attempts + 1 else s.attempts end,
    next_attempt_at = case
      when r.result in ('retry', 'saturated') and s.content_hash = r.claimed_hash
        then now() + make_interval(secs => coalesce(r.retry_in_seconds, 60))
      else null
    end,
    last_error = case when r.result in ('retry', 'saturated') then left(r.error, 500) else s.last_error end,
    duplicate_of = coalesce(r.duplicate_of, s.duplicate_of),
    target_table = coalesce(r.target_table, s.target_table),
    target_id = coalesce(r.target_id, s.target_id),
    -- Lo decidido se conserva junto con lo anterior: sirve para medir y para auditar.
    decision = case when r.decision is null or s.content_hash is distinct from r.claimed_hash then s.decision
      else r.decision || jsonb_build_object('at', now(), 'previous', coalesce(s.decision -> 'previous', '[]'::jsonb)) end,
    rescued_images = coalesce(r.rescued_images, s.rescued_images),
    is_update = case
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
    duplicate_of uuid, target_table text, target_id uuid, decision jsonb, rescued_images text[]
  )
  where s.id = r.id and s.claimed_by = p_holder;
  get diagnostics n = row_count;
  return n;
end $$;

-- Devuelve además la decisión anterior y las fotos rescatadas (cambia el tipo de retorno).
drop function if exists public.claim_fb_scraped_posts(text, integer, integer);
create function public.claim_fb_scraped_posts(p_holder text, p_limit integer, p_stale_seconds integer)
returns table (id uuid, raw jsonb, content_hash text, fingerprint text, is_update boolean, target_table text, target_id uuid,
  attempts integer, group_key text, import_batch_id uuid, dedup_key text, decision jsonb, rescued_images text[])
language plpgsql set search_path = public, pg_temp as $$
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
  returning s.id, s.raw, s.content_hash, s.fingerprint, s.is_update, s.target_table, s.target_id, s.attempts,
            s.group_key, s.import_batch_id, s.dedup_key, s.decision, s.rescued_images;
end $$;

-- ------------------------------------------------------------
-- Volver a evaluar lo ya pagado. No toca Apify: solo devuelve filas a la cola.
-- ------------------------------------------------------------
create or replace function public.requeue_fb_scraped_posts(p_ids uuid[], p_forced boolean default false)
returns integer language plpgsql set search_path = public, pg_temp as $$
declare n integer;
begin
  update public.fb_scraped_posts s set
    status = 'pending', attempts = 0, next_attempt_at = null, last_error = null, processed_at = null, duplicate_of = null,
    decision = jsonb_strip_nulls(jsonb_build_object('recovered', true, 'forced', case when p_forced then true end))
      || jsonb_build_object('previous', coalesce(s.decision -> 'previous', '[]'::jsonb)
        || jsonb_build_array(coalesce(s.decision - 'previous', '{}'::jsonb) || jsonb_build_object('status', s.status, 'until', now())))
  where s.id = any (p_ids)
    and s.status in ('ignored', 'error', 'needs_manual_review')
    -- Lo ya importado no se duplica, y sin contenido no hay nada que evaluar.
    and s.target_id is null and s.raw_purged_at is null and s.raw <> '{}'::jsonb;
  get diagnostics n = row_count;
  return n;
end $$;

-- Cierra un caso de la bandeja por decisión del operador.
create or replace function public.resolve_fb_scraped_post(p_id uuid, p_result text)
returns text[] language plpgsql set search_path = public, pg_temp as $$
declare v_images text[];
begin
  if p_result not in ('ignored', 'duplicate') then raise exception 'Resultado no válido' using errcode = '22023'; end if;
  select s.rescued_images into v_images from public.fb_scraped_posts s where s.id = p_id and s.status in ('needs_manual_review', 'error') for update;
  if not found then return null; end if;
  update public.fb_scraped_posts s set status = p_result, processed_at = now(), rescued_images = null,
    decision = coalesce(s.decision, '{}'::jsonb) || jsonb_build_object('by', 'operador', 'at', now(),
      'previous', coalesce(s.decision -> 'previous', '[]'::jsonb) || jsonb_build_array(coalesce(s.decision - 'previous', '{}'::jsonb) || jsonb_build_object('status', s.status)))
  where s.id = p_id;
  return coalesce(v_images, '{}');
end $$;

-- La purga por antigüedad no toca lo que sigue esperando una decisión.
create or replace function public.purge_fb_scraped_posts_raw(p_older_than_days integer)
returns integer language plpgsql set search_path = public, pg_temp as $$
declare n integer;
begin
  if p_older_than_days < 7 then raise exception 'p_older_than_days debe ser >= 7'; end if;
  update public.fb_scraped_posts
     set raw = '{}'::jsonb, author_id = null, last_error = null, raw_purged_at = now()
   where raw_purged_at is null
     and (status in ('saved', 'updated', 'ignored', 'duplicate')
       -- Sin límite, un caso olvidado conservaría datos personales para siempre.
       or (status in ('error', 'needs_manual_review') and coalesce(processed_at, last_seen_at) < now() - make_interval(days => p_older_than_days * 2)))
     and coalesce(processed_at, last_seen_at) < now() - make_interval(days => p_older_than_days);
  get diagnostics n = row_count;
  return n;
end $$;

-- ------------------------------------------------------------
-- Gemini: cuenta diaria y pausa compartidas por todas las instancias
-- ------------------------------------------------------------
create table if not exists public.gemini_usage (
  day date primary key,
  requests integer not null default 0,
  saturated integer not null default 0
);
create table if not exists public.gemini_state (
  id boolean primary key default true check (id),
  paused_until timestamptz,
  streak integer not null default 0
);
insert into public.gemini_state default values on conflict do nothing;
alter table public.gemini_usage enable row level security;
alter table public.gemini_state enable row level security;
revoke all on public.gemini_usage, public.gemini_state from public, anon, authenticated;
grant select on public.gemini_usage, public.gemini_state to service_role;

-- La cuota gratuita se reinicia a medianoche del Pacífico.
create or replace function public.take_gemini_request(p_daily_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_until timestamptz; v_day date := (now() at time zone 'America/Los_Angeles')::date; v_n integer;
begin
  select paused_until into v_until from public.gemini_state;
  if v_until > now() then
    return jsonb_build_object('ok', false, 'why', 'pausa', 'wait_seconds', ceil(extract(epoch from v_until - now()))::integer);
  end if;
  insert into public.gemini_usage as u (day, requests) values (v_day, 1)
  on conflict (day) do update set requests = u.requests + 1 where u.requests < p_daily_limit
  returning requests into v_n;
  if v_n is null then
    return jsonb_build_object('ok', false, 'why', 'limite_diario',
      'wait_seconds', ceil(extract(epoch from ((v_day + 1)::timestamp at time zone 'America/Los_Angeles') - now()))::integer + 600);
  end if;
  return jsonb_build_object('ok', true);
end $$;

-- Sin segundos: 2, 4, 8... hasta 60 minutos según las veces seguidas que se saturó.
create or replace function public.pause_gemini(p_seconds integer default null) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_seconds integer;
begin
  update public.gemini_state s set streak = s.streak + 1,
    paused_until = greatest(coalesce(s.paused_until, '-infinity'), now() + make_interval(secs => case when p_seconds is null then least(120 * power(2, least(s.streak, 5)), 3600)::integer else least(greatest(p_seconds, 1), 90000) end))
  returning ceil(extract(epoch from s.paused_until - now()))::integer into v_seconds;
  insert into public.gemini_usage as u (day, saturated) values ((now() at time zone 'America/Los_Angeles')::date, 1)
  on conflict (day) do update set saturated = u.saturated + 1;
  return v_seconds;
end $$;

create or replace function public.gemini_succeeded() returns void
language sql security definer set search_path = '' as $$
  update public.gemini_state set streak = 0, paused_until = null where streak > 0
$$;

-- ------------------------------------------------------------
-- Estadísticas. Se calculan siempre de las publicaciones, así que una propiedad
-- recuperada suma al grupo y a la fecha en que se pagó. Dos correcciones:
--   * lo que aún no tiene decisión no cuenta como fracaso del grupo;
--   * una posible repetida no cuenta como propiedad útil hasta que se apruebe.
-- ------------------------------------------------------------
create or replace function public.fb_group_performance(p_days integer)
returns table (group_key text, extracted bigint, unique_posts bigint, repeated bigint, duplicates bigint, cross_duplicates bigint, useful bigint, demands bigint,
  zones bigint, freshness_hours numeric, posts_per_day numeric, last_run_at timestamptz, cost_usd numeric, score_useful numeric, score_extracted numeric)
language sql stable set search_path = '' as $$
  with posts as (
    select s.group_key, s.status, s.target_table, s.posted_at, s.first_seen_run, s.first_seen_at, lower(btrim(p.zone)) as zone,
      s.status in ('pending', 'processing', 'error', 'needs_manual_review') and s.target_id is null as undecided,
      power(0.5, extract(epoch from now() - s.first_seen_at) / (14 * 86400)) as weight,
      case when row_number() over (partition by p.id order by s.first_seen_at, s.id) = 1
        and not (p.needs_review and 'posible_repetida' = any (p.import_flags)) then p.id end as property_id,
      -- De quién es copia: otra publicación, o la propiedad con la que coincidió.
      case when s.status = 'duplicate' then coalesce(
        (select o.group_key from public.fb_scraped_posts o where o.id = s.duplicate_of),
        (select o.group_key from public.fb_scraped_posts o where o.target_table = 'properties' and o.target_id::text = s.decision ->> 'property_id' order by o.first_seen_at limit 1)) end as twin_group
    from public.fb_scraped_posts s
    left join public.properties p on s.target_table = 'properties' and p.id = s.target_id
    where s.first_seen_at > now() - make_interval(days => p_days)
  ), per_group as (
    select group_key, count(*) as n, count(*) filter (where status = 'duplicate') as dup,
      count(*) filter (where twin_group is not null and twin_group <> group_key) as cross_dup,
      count(property_id) as useful, count(*) filter (where status in ('saved', 'updated') and target_table = 'demands') as demands,
      count(distinct zone) filter (where property_id is not null and zone <> '') as zones,
      percentile_cont(0.5) within group (order by extract(epoch from first_seen_at - posted_at) / 3600) filter (where property_id is not null) as fresh,
      sum(weight) as w_n, coalesce(sum(weight) filter (where property_id is not null), 0) as w_useful,
      coalesce(sum(weight) filter (where undecided), 0) as w_undecided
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
    round(coalesce(p.w_useful, 0)::numeric, 4),
    round(greatest(greatest(coalesce(r.w_extracted, 0), coalesce(p.w_n, 0)) - coalesce(p.w_undecided, 0), 0)::numeric, 4)
  from public.fb_groups f
  left join per_group p using (group_key) left join density d using (group_key) left join runs r using (group_key)
  left join public.fb_group_checkpoints c using (group_key)
  where f.deleted_at is null
$$;

-- El historial por cuenta contaba lo guardado DURANTE cada corrida: lo clasificado
-- después (o recuperado) no aparecía. Ahora cuenta lo que esa corrida acabó dando.
create or replace function public.apify_account_history()
returns table (account_id uuid, month date, runs bigint, failed bigint, posts bigint, saved bigint, cost_usd numeric, runs_without_cost bigint)
language sql stable security definer set search_path = '' as $$
  select r.account_id, date_trunc('month', r.started_at at time zone 'America/Tijuana')::date,
    count(*), count(*) filter (where r.status = 'failed'), coalesce(sum(r.posts_extracted), 0),
    coalesce(sum(s.saved), 0)::bigint, coalesce(sum(r.cost_usd), 0), count(*) filter (where r.cost_usd is null)
  from public.apify_sync_runs r
  left join (select first_seen_run, count(*) as saved from public.fb_scraped_posts where status in ('saved', 'updated') group by 1) s on s.first_seen_run = r.id
  where r.account_id is not null
  group by 1, 2 order by 2 desc
$$;

-- ------------------------------------------------------------
-- Permisos: solo el servidor
-- ------------------------------------------------------------
do $$
declare fn text;
begin
  foreach fn in array array['claim_fb_scraped_posts(text,integer,integer)', 'complete_fb_scraped_posts(text,jsonb,integer)', 'requeue_fb_scraped_posts(uuid[],boolean)',
    'resolve_fb_scraped_post(uuid,text)', 'purge_fb_scraped_posts_raw(integer)', 'take_gemini_request(integer)', 'pause_gemini(integer)', 'gemini_succeeded()',
    'fb_group_performance(integer)', 'apify_account_history()'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', fn);
    execute format('grant execute on function public.%s to service_role', fn);
  end loop;
end $$;

notify pgrst, 'reload schema';
