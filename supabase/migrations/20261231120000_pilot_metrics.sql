-- Medición del piloto: qué fue de cada publicación pagada, rendimiento que solo
-- aprende de lo comprobado y resultado de cada corrida.
--
-- Requiere 20261230120000. Idempotente. No modifica propiedades ni publicaciones.
do $$ begin
  if to_regprocedure('public.requeue_fb_scraped_posts(uuid[],boolean)') is null then
    raise exception 'Falta aplicar 20261230120000_post_recovery.sql';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. Qué decidió el operador con cada borrador. Descartar borra la propiedad, así que
--    sin esto no se distinguía de una aprobada que después se rentó y se eliminó.
-- ------------------------------------------------------------
alter table public.fb_scraped_posts add column if not exists review text check (review in ('aprobada', 'descartada', 'repetida'));
alter table public.fb_scraped_posts add column if not exists reviewed_at timestamptz;
create index if not exists fb_scraped_posts_property_idx on public.fb_scraped_posts (target_id) where target_table = 'properties';

create or replace function public.record_property_review() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_review text;
begin
  v_review := case
    when tg_op = 'UPDATE' or not coalesce(old.needs_review, false) then 'aprobada'
    when 'posible_repetida' = any (old.import_flags) then 'repetida'
    else 'descartada' end;
  update public.fb_scraped_posts s set review = v_review, reviewed_at = now(),
    -- Con qué anuncio coincidía: dice si la repetida venía de otro grupo.
    decision = case when v_review = 'repetida' and old.possible_duplicate_of is not null
      then coalesce(s.decision, '{}'::jsonb) || jsonb_build_object('property_id', old.possible_duplicate_of) else s.decision end
  where s.target_table = 'properties' and s.target_id = old.id and s.review is distinct from 'aprobada';
  return null;
end $$;
create or replace trigger properties_review_approved after update of needs_review on public.properties
  for each row when (old.needs_review and not new.needs_review) execute function public.record_property_review();
create or replace trigger properties_review_deleted after delete on public.properties
  for each row when (old.source = 'apify_facebook') execute function public.record_property_review();

-- ------------------------------------------------------------
-- 2. Una fila por publicación pagada, con su desenlace. Todas las estadísticas salen de aquí.
--    aprobada | potencial (borrador nuevo sin avisos) | recuperada (del historial, por
--    revisar) | en_duda (posible repetida o anuncio viejo, por revisar) | repetida |
--    descartada | solicitud | no_sirve | sin_decidir
-- ------------------------------------------------------------
create or replace view public.fb_post_outcomes with (security_invoker = true) as
  with base as (
    select s.*, p.id as property_id, p.needs_review, p.import_flags, lower(btrim(p.zone)) as zone,
      coalesce((s.decision ->> 'recovered')::boolean, false) as recovered,
      -- Una propiedad cuenta una vez, para la publicación que la trajo primero.
      s.target_table = 'properties' and row_number() over (partition by s.target_table, s.target_id order by s.first_seen_at, s.id) > 1 as again
    from public.fb_scraped_posts s
    left join public.properties p on s.target_table = 'properties' and p.id = s.target_id
  ), judged as (
    select b.*, case
      when b.target_table = 'properties' and b.target_id is not null then case
        when b.again then 'repetida'
        when b.property_id is null then coalesce(b.review, 'descartada')
        when not coalesce(b.needs_review, false) then 'aprobada'
        when 'posible_repetida' = any (b.import_flags) then 'en_duda'
        when b.recovered then 'recuperada'
        when b.import_flags && array['confirmar_vigencia', 'posible_vencida'] then 'en_duda'
        else 'potencial' end
      when b.status = 'duplicate' then 'repetida'
      when b.status in ('saved', 'updated') then 'solicitud'
      when b.status = 'ignored' then 'no_sirve'
      else 'sin_decidir' end as outcome
    from base b
  )
  select j.id, j.group_key, j.first_seen_run, j.first_seen_at, j.posted_at, j.property_id, j.zone, j.recovered, j.outcome,
    -- Aprende: lo pendiente dudoso no dice nada del grupo, y descartar una recuperada vieja tampoco.
    j.outcome not in ('sin_decidir', 'recuperada', 'en_duda') and not (j.recovered and j.outcome = 'descartada') as learns,
    -- Verdaderamente nueva: llegó en su corrida, recién publicada, y no salió del historial.
    j.outcome in ('aprobada', 'potencial') and not j.recovered and j.posted_at > j.first_seen_at - interval '3 days' as brand_new,
    -- De quién es copia: otra publicación, o la propiedad con la que coincidió.
    case when j.outcome = 'repetida' then coalesce(
      (select o.group_key from public.fb_scraped_posts o where o.id = j.duplicate_of),
      (select o.group_key from public.fb_scraped_posts o where o.target_table = 'properties' and o.id <> j.id
        and o.target_id = coalesce((j.decision ->> 'property_id')::uuid, case when j.again then j.target_id end) order by o.first_seen_at limit 1)) end as twin_group
  from judged j;

-- ------------------------------------------------------------
-- 3. Rendimiento por grupo.
--    útil = aprobada + potencial. El aprendizaje (score_*) cuenta la aprobada entera y la
--    potencial según la proporción que el operador suele aprobar: ni la da por buena ni
--    castiga al grupo porque nadie la ha revisado. Lo repetido y ya pagado sí resta.
-- ------------------------------------------------------------
drop function if exists public.fb_group_performance(integer);
create function public.fb_group_performance(p_days integer)
returns table (group_key text, extracted bigint, unique_posts bigint, repeated bigint, duplicates bigint, cross_duplicates bigint, useful bigint, demands bigint,
  zones bigint, freshness_hours numeric, posts_per_day numeric, last_run_at timestamptz, cost_usd numeric, score_useful numeric, score_extracted numeric,
  approved bigint, potential bigint, recovered bigint, doubtful bigint, discarded bigint, brand_new bigint)
language sql stable set search_path = '' as $$
  with posts as (
    select o.*, o.outcome in ('aprobada', 'potencial') as useful, power(0.5, extract(epoch from now() - o.first_seen_at) / (14 * 86400)) as weight
    from public.fb_post_outcomes o where o.first_seen_at > now() - make_interval(days => p_days)
  ), approval as (
    -- Con pocas revisiones se acerca a 80 %.
    select (count(*) filter (where outcome = 'aprobada') + 8.0) / (count(*) filter (where outcome in ('aprobada', 'descartada') and learns) + 10.0) as rate from posts
  ), per_group as (
    select p.group_key, count(*) as n, count(*) filter (where outcome = 'repetida') as dup,
      count(*) filter (where twin_group <> p.group_key) as cross_dup,
      count(*) filter (where useful) as useful, count(*) filter (where outcome = 'solicitud') as demands,
      count(distinct zone) filter (where useful and zone <> '') as zones,
      percentile_cont(0.5) within group (order by extract(epoch from first_seen_at - posted_at) / 3600) filter (where useful) as fresh,
      count(*) filter (where outcome = 'aprobada') as approved, count(*) filter (where outcome = 'potencial') as potential,
      count(*) filter (where recovered and property_id is not null) as recovered, count(*) filter (where outcome = 'en_duda') as doubtful,
      count(*) filter (where outcome = 'descartada') as discarded, count(*) filter (where brand_new) as brand_new,
      coalesce(sum(weight) filter (where learns), 0) as w_n,
      coalesce(sum(weight * case outcome when 'aprobada' then 1 else a.rate end) filter (where useful), 0) as w_useful
    from posts p cross join approval a group by p.group_key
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
      sum(greatest((g ->> 'extracted')::numeric - (g ->> 'new')::numeric, 0) * power(0.5, extract(epoch from now() - r.started_at) / (14 * 86400))) as w_repeated
    from public.apify_sync_runs r cross join lateral jsonb_array_elements(r.group_stats) g
    where r.started_at > now() - make_interval(days => p_days) group by 1
  )
  select f.group_key, greatest(coalesce(r.extracted, 0), coalesce(p.n, 0) + coalesce(r.repeated, 0))::bigint, coalesce(p.n, 0), coalesce(r.repeated, 0)::bigint, coalesce(p.dup, 0),
    coalesce(p.cross_dup, 0), coalesce(p.useful, 0), coalesce(p.demands, 0), coalesce(p.zones, 0), round(p.fresh::numeric, 1), round(d.per_day, 1), c.last_success_at, r.cost,
    round(coalesce(p.w_useful, 0)::numeric, 4), round((coalesce(p.w_n, 0) + coalesce(r.w_repeated, 0))::numeric, 4),
    coalesce(p.approved, 0), coalesce(p.potential, 0), coalesce(p.recovered, 0), coalesce(p.doubtful, 0), coalesce(p.discarded, 0), coalesce(p.brand_new, 0)
  from public.fb_groups f
  left join per_group p using (group_key) left join density d using (group_key) left join runs r using (group_key)
  left join public.fb_group_checkpoints c using (group_key)
  where f.deleted_at is null
$$;

-- ------------------------------------------------------------
-- 4. Resultado de cada corrida por grupo: lo que acabó dando, no lo que parecía al
--    terminar. Una corrida sin datos de grupos (falló) aparece con el grupo vacío.
-- ------------------------------------------------------------
create or replace function public.extraction_run_results(p_days integer)
returns table (day date, run_id uuid, started_at timestamptz, kind text, status text, plan_date date, group_key text, extracted bigint, new_posts bigint, repeated bigint,
  duplicates bigint, cross_duplicates bigint, approved bigint, potential bigint, doubtful bigint, discarded bigint, brand_new bigint, demands bigint, undecided bigint,
  freshness_hours numeric, cost_usd numeric)
language sql stable set search_path = '' as $$
  with tz as (select coalesce((select c.timezone from public.apify_extraction_config c), 'America/Tijuana') as name), runs as (
    select r.*, g ->> 'group_key' as gk, coalesce((g ->> 'extracted')::bigint, 0) as g_extracted, coalesce((g ->> 'new')::bigint, 0) as g_new,
      (select q.plan_id from public.import_requests q where q.apify_run_id = r.apify_run_id and q.plan_id is not null limit 1) as plan_id
    from public.apify_sync_runs r left join lateral jsonb_array_elements(r.group_stats) g on true
    where (r.started_at at time zone (select name from tz))::date > (now() at time zone (select name from tz))::date - p_days
  ), results as (
    select o.first_seen_run, o.group_key, count(*) filter (where outcome = 'repetida') as dup, count(*) filter (where twin_group <> o.group_key) as cross_dup,
      count(*) filter (where outcome = 'aprobada') as approved, count(*) filter (where outcome = 'potencial') as potential,
      count(*) filter (where outcome in ('en_duda', 'recuperada')) as doubtful, count(*) filter (where outcome = 'descartada') as discarded,
      count(*) filter (where brand_new) as brand_new, count(*) filter (where outcome = 'solicitud') as demands, count(*) filter (where outcome = 'sin_decidir') as undecided,
      percentile_cont(0.5) within group (order by extract(epoch from first_seen_at - posted_at) / 3600) filter (where outcome in ('aprobada', 'potencial')) as fresh
    from public.fb_post_outcomes o where o.first_seen_run in (select id from runs) group by 1, 2
  )
  select (r.started_at at time zone (select name from tz))::date, r.id, r.started_at, r.run_kind, r.status, p.plan_date, r.gk, r.g_extracted, r.g_new, greatest(r.g_extracted - r.g_new, 0),
    coalesce(o.dup, 0), coalesce(o.cross_dup, 0), coalesce(o.approved, 0), coalesce(o.potential, 0), coalesce(o.doubtful, 0), coalesce(o.discarded, 0), coalesce(o.brand_new, 0),
    coalesce(o.demands, 0), coalesce(o.undecided, 0), round(o.fresh::numeric, 1),
    round(case when r.gk is null or r.posts_extracted = 0 then r.cost_usd / count(*) over (partition by r.id) else r.cost_usd * r.g_extracted / r.posts_extracted end, 5)
  from runs r left join results o on o.first_seen_run = r.id and o.group_key = r.gk left join public.extraction_plans p on p.id = r.plan_id
  order by r.started_at desc, r.gk
$$;

-- ------------------------------------------------------------
-- 5. Qué respondió el planificador cada vez que se le llamó: explica también los días en
--    que no extrajo. Se guarda 30 días en lugar de 2.
-- ------------------------------------------------------------
alter table public.extraction_ticks add column if not exists result jsonb;
create or replace function public.send_extraction_tick(p_url text, p_purpose text) returns void
language plpgsql set search_path = '' as $$
declare v_token text := gen_random_uuid()::text || gen_random_uuid()::text; v_hash text; v_request bigint;
begin
  v_hash := encode(sha256(convert_to(v_token, 'UTF8')), 'hex');
  delete from public.extraction_ticks where created_at < now() - interval '30 days';
  insert into public.extraction_ticks (token_hash, purpose) values (v_hash, p_purpose);
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 60000)' into v_request
    using p_url || '/api/cron/extraction', jsonb_build_object('token', v_token), '{"Content-Type": "application/json"}'::jsonb;
  update public.extraction_ticks set request_id = v_request where token_hash = v_hash;
end $$;

-- ------------------------------------------------------------
-- 6. Permisos: solo el servidor
-- ------------------------------------------------------------
revoke all on public.fb_post_outcomes from public, anon, authenticated;
grant select on public.fb_post_outcomes to service_role;
revoke all on function public.record_property_review(), public.send_extraction_tick(text, text) from public, anon, authenticated, service_role;
revoke all on function public.fb_group_performance(integer), public.extraction_run_results(integer) from public, anon, authenticated;
grant execute on function public.fb_group_performance(integer), public.extraction_run_results(integer) to service_role;

notify pgrst, 'reload schema';
