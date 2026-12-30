-- Publicación inteligente: registro de quién decidió cada publicación, simulación de la
-- publicación automática y su interruptor, que nace apagado.
--
-- Requiere 20261231130000. Idempotente. No publica ni oculta nada, y no toca el
-- planificador, sus estadísticas ni fb_scraped_posts.
do $$ begin
  if to_regprocedure('public.end_extraction_pilot()') is null then
    raise exception 'Falta aplicar 20261231130000_pilot_window.sql';
  end if;
end $$;

-- ------------------------------------------------------------
-- 1. Registro: solo se agrega. Sin llave foránea, para que descartar no borre la historia.
-- ------------------------------------------------------------
create table if not exists public.publication_events (
  id bigint generated always as identity primary key,
  property_id uuid not null,
  kind text not null check (kind in ('recomendacion', 'aprobacion_individual', 'aprobacion_bloque', 'aprobacion_automatica', 'aprobacion_sin_origen', 'descarte', 'reversion', 'evaluacion')),
  actor text not null,
  ready boolean,
  score smallint check (score between 0 and 100),
  reasons text[] not null default '{}',
  checks jsonb,
  rules_version int,
  -- Cómo era el anuncio en ese momento.
  fingerprint text,
  verdict text check (verdict in ('correcta', 'incorrecta', 'revisar')),
  -- historica: anuncio ya decidido, evaluado como llegó. descartada: publicación que no llegó a borrador (property_id guarda su id).
  origin text not null default 'actual' check (origin in ('actual', 'historica', 'descartada')),
  batch_id uuid,
  created_at timestamptz not null default now(),
  check (kind <> 'recomendacion' or (ready is not null and score is not null and rules_version is not null and fingerprint is not null)),
  check (kind <> 'evaluacion' or (verdict is not null and ready is not null and rules_version is not null and fingerprint is not null))
);
create index if not exists publication_events_property_idx on public.publication_events (property_id, id desc);
create unique index if not exists publication_events_batch_uniq on public.publication_events (property_id, batch_id) where kind = 'evaluacion';
create unique index if not exists publication_events_history_uniq on public.publication_events (property_id) where origin <> 'actual';
comment on column public.publication_events.kind is 'evaluacion: una persona juzgó el anuncio sin ver qué recomendaba el sistema, y no lo publica. aprobacion_sin_origen: publicada fuera del panel (mantenimiento); no cuenta para medir la precisión';

create table if not exists public.publication_settings (
  id boolean primary key default true check (id),
  auto_enabled boolean not null default false,
  min_score smallint not null default 80 check (min_score between 80 and 100),
  -- Mientras sea false, el planificador contaría una aprobación automática como humana.
  -- Lo pondrá en true la migración que separe ese aprendizaje.
  learning_separated boolean not null default false,
  -- Evidencia exigida: propiedades DISTINTAS que el sistema recomendó y una persona evaluó.
  -- Las primeras 30 son una evaluación inicial y nunca bastan. 60 sin un solo error
  -- permiten afirmar, con 95 % de confianza, que se equivoca en menos de 5 de cada 100.
  min_sample int not null default 60 check (min_sample > 30),
  min_precision numeric not null default 0.95 check (min_precision between 0.90 and 1),
  -- La versión de reglas más reciente que ha recomendado algo.
  rules_version int not null default 1,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into public.publication_settings default values on conflict do nothing;

-- Última comprobación de cada borrador: con qué datos y contra qué catálogo se hizo.
create table if not exists public.publication_checks (
  property_id uuid primary key references public.properties (id) on delete cascade,
  ready boolean not null,
  score smallint not null,
  reasons text[] not null,
  rules_version int not null,
  fingerprint text not null,
  catalog text not null,
  checked_at timestamptz not null default now()
);

-- Todo lo que las reglas miran de un anuncio. needs_review queda fuera: publicarlo no lo cambia.
create or replace function public.property_fingerprint(p public.properties) returns text
language sql stable set search_path = '' as $$
  select md5(row(p.title, p.price, p.zone, p.bedrooms, p.whatsapp, p.description, p.images, p.image_phashes, extract(epoch from p.posted_at), p.import_flags,
    p.possible_duplicate_of, p.source_url, p.source, p.status, extract(epoch from p.created_at), extract(epoch from p.renewed_at))::text)
$$;
create or replace function public.catalog_version() returns text
language sql stable security definer set search_path = '' as $$
  select md5(coalesce(string_agg(public.property_fingerprint(p), '' order by p.id), '')) from public.properties p
$$;

alter table public.publication_events enable row level security;
alter table public.publication_checks enable row level security;
alter table public.publication_settings enable row level security;
revoke all on public.publication_events, public.publication_settings, public.publication_checks from public, anon, authenticated, service_role;
grant select on public.publication_events, public.publication_settings, public.publication_checks to service_role;

-- ------------------------------------------------------------
-- 2. Cada aprobación y cada descarte de un borrador importado queda anotado, venga de donde venga.
-- ------------------------------------------------------------
create or replace function public.log_publication_decision() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.publication_events (property_id, kind, actor, batch_id) values (
    old.id,
    case when tg_op = 'DELETE' then 'descarte' else coalesce(nullif(current_setting('renta.approval', true), ''), 'aprobacion_sin_origen') end,
    coalesce(auth.jwt() ->> 'email', 'sistema'),
    nullif(current_setting('renta.batch', true), '')::uuid);
  return null;
end $$;
create or replace trigger properties_log_approval after update of needs_review on public.properties
  for each row when (old.needs_review and not new.needs_review and old.source = 'apify_facebook') execute function public.log_publication_decision();
create or replace trigger properties_log_discard after delete on public.properties
  for each row when (old.needs_review and old.source = 'apify_facebook') execute function public.log_publication_decision();

-- La usa el panel. Corre con los permisos de quien llama: las políticas de siempre deciden si puede.
create or replace function public.publish_property(p_id uuid, p_title text, p_price numeric, p_zone text, p_batch uuid default null) returns boolean
language plpgsql security invoker set search_path = '' as $$
declare v_found boolean;
begin
  perform set_config('renta.approval', case when p_batch is null then 'aprobacion_individual' else 'aprobacion_bloque' end, true), set_config('renta.batch', coalesce(p_batch::text, ''), true);
  update public.properties set needs_review = false, title = p_title, price = p_price, zone = p_zone where id = p_id;
  v_found := found;
  perform set_config('renta.approval', '', true), set_config('renta.batch', '', true);
  return v_found;
end $$;

-- ------------------------------------------------------------
-- 3. Recomendaciones. p_catalog: catalog_version() leída ANTES de evaluar. Si algo cambió
--    mientras tanto no anota nada (null) y hay que volver a evaluar.
-- ------------------------------------------------------------
create or replace function public.record_recommendations(p_rows jsonb, p_catalog text) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  if p_catalog is distinct from public.catalog_version() then return null; end if;
  update public.publication_settings set rules_version = greatest(rules_version, coalesce((select max((r ->> 'rules_version')::int) from jsonb_array_elements(p_rows) r), 0)) where id;
  with fresh as (
    select r.*, public.property_fingerprint(p) as fingerprint
    from jsonb_to_recordset(p_rows) as r (property_id uuid, ready boolean, score smallint, reasons text[], checks jsonb, rules_version int)
    join public.properties p on p.id = r.property_id and p.needs_review
    -- Una versión anterior de la app no pisa lo que ya evaluó una más nueva.
    where r.rules_version = (select s.rules_version from public.publication_settings s) and p_catalog = public.catalog_version()
  ), saved as (
    insert into public.publication_checks as c (property_id, ready, score, reasons, rules_version, fingerprint, catalog)
    select f.property_id, f.ready, f.score, f.reasons, f.rules_version, f.fingerprint, p_catalog from fresh f
    on conflict (property_id) do update set ready = excluded.ready, score = excluded.score, reasons = excluded.reasons, rules_version = excluded.rules_version,
      fingerprint = excluded.fingerprint, catalog = excluded.catalog, checked_at = now()
  )
  insert into public.publication_events (property_id, kind, actor, ready, score, reasons, checks, rules_version, fingerprint)
  select f.property_id, 'recomendacion', 'sistema', f.ready, f.score, f.reasons, f.checks, f.rules_version, f.fingerprint
  from fresh f
  left join lateral (select e.* from public.publication_events e where e.property_id = f.property_id and e.kind = 'recomendacion' order by e.id desc limit 1) l on true
  where l.id is null or (l.ready, l.score, l.reasons, l.rules_version, l.fingerprint) is distinct from (f.ready, f.score, f.reasons, f.rules_version, f.fingerprint);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- ------------------------------------------------------------
-- 4. Revisión rápida: varias evaluaciones de una vez, una fila por propiedad. No publica ni
--    descarta. Si el anuncio cambió desde que se mostró, esa evaluación no se guarda.
-- ------------------------------------------------------------
create or replace function public.save_evaluations(p_rows jsonb, p_by text, p_batch uuid) returns table (property_id uuid, ready boolean, verdict text)
language sql security definer set search_path = '' as $$
  insert into public.publication_events as e (property_id, kind, actor, ready, score, reasons, rules_version, fingerprint, verdict, batch_id)
  select distinct on (c.property_id) c.property_id, 'evaluacion', p_by, c.ready, c.score, c.reasons, c.rules_version, c.fingerprint, r.verdict, p_batch
  from jsonb_to_recordset(p_rows) as r (property_id uuid, verdict text, fingerprint text)
  join public.publication_checks c on c.property_id = r.property_id and c.fingerprint = r.fingerprint
  join public.properties p on p.id = c.property_id and p.needs_review and public.property_fingerprint(p) = c.fingerprint
  on conflict (property_id, batch_id) where kind = 'evaluacion' do nothing
  returning e.property_id, e.ready, e.verdict
$$;

-- Evaluaciones hechas fuera, sobre una copia del historial. Una por caso y sin repetir al
-- reintentar. Solo por mantenimiento: ni la app ni el servidor pueden llamarla.
create or replace function public.import_evaluations(p_rows jsonb, p_by text) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  insert into public.publication_events (property_id, kind, origin, actor, ready, score, reasons, rules_version, fingerprint, verdict, created_at)
  select r.id, 'evaluacion', r.origin, p_by, r.ready, r.score, coalesce(r.reasons, '{}'), r.rules_version, 'importacion', r.verdict, r.at
  from jsonb_to_recordset(p_rows) as r (id uuid, origin text, ready boolean, score smallint, reasons text[], rules_version int, verdict text, at timestamptz)
  where r.origin in ('historica', 'descartada')
  on conflict (property_id) where origin <> 'actual' do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- ------------------------------------------------------------
-- 5. Precisión, solo con las reglas vigentes. Cada propiedad cuenta UNA vez: vale su última
--    evaluación, y si la tiene, su aprobación o descarte ya no se suma aparte.
--      right: recomendada y correcta          wrong: recomendada y no debía publicarse así
--      missed: mandada a revisión y correcta  held: mandada a revisión con razón
--    Retirar algo que publicó el sistema cuenta como error suyo.
-- ------------------------------------------------------------
create or replace function public.publication_accuracy() returns jsonb
language sql stable security definer set search_path = '' as $$
  with rules as (select s.rules_version as v from public.publication_settings s),
  judged as (
    select distinct on (e.property_id) e.property_id, 'evaluations' as source, e.ready, e.verdict = 'correcta' as good, e.reasons, e.origin
    from public.publication_events e, rules where e.kind in ('evaluacion', 'reversion') and e.origin <> 'descartada' and e.rules_version = rules.v
    -- Una evaluación actual pesa más que la histórica del mismo anuncio, sin importar cuál se cargó después.
    order by e.property_id, (e.origin = 'actual') desc, e.id desc
  ), decided as (
    select distinct on (e.property_id) e.property_id, e.id, case when e.kind = 'aprobacion_bloque' then 'bulk' else 'individual' end as source, e.kind <> 'descarte' as good
    from public.publication_events e where e.kind in ('aprobacion_individual', 'aprobacion_bloque', 'descarte') and e.property_id not in (select property_id from judged)
    order by e.property_id, e.id desc
  ), advised as (
    select d.property_id, d.source, case when l.rules_version = rules.v then l.ready end as ready, d.good, l.reasons
    from decided d cross join rules
    left join lateral (select e.* from public.publication_events e where e.property_id = d.property_id and e.kind = 'recomendacion' and e.id < d.id order by e.id desc limit 1) l on true
  ), cases as (select property_id, source, ready, good, reasons from judged union all select * from advised),
  totals as (
    select k.source, count(*) filter (where ready and good) as right, count(*) filter (where ready and not good) as wrong,
      count(*) filter (where not ready and good) as missed, count(*) filter (where not ready and not good) as held
    from (values ('evaluations'), ('individual'), ('bulk')) k (source) left join cases using (source) group by k.source
  )
  select (select jsonb_object_agg(t.source, jsonb_build_object('right', t.right, 'wrong', t.wrong, 'missed', t.missed, 'held', t.held, 'precision', t.right::numeric / nullif(t.right + t.wrong, 0))) from totals t)
    || jsonb_build_object(
      'withoutRecommendation', (select count(*) from advised where ready is null),
      -- Cuántas de las recomendadas evaluadas vienen del historial.
      'historical', (select count(*) from judged where ready and origin = 'historica'),
      -- Descartadas al clasificar: miden al clasificador, no la publicación; no entran en la precisión.
      'discarded', (select jsonb_build_object('evaluated', count(*), 'valid', count(*) filter (where e.verdict = 'correcta')) from public.publication_events e where e.origin = 'descartada'),
      -- Por qué se dejaron fuera las que eran válidas: dice qué regla sobra.
      'missedReasons', coalesce((select jsonb_object_agg(m.reason, m.n) from (select u.reason, count(*) as n from judged j, unnest(j.reasons) u (reason) where not j.ready and j.good group by 1) m), '{}'::jsonb))
$$;

-- ------------------------------------------------------------
-- 6. Interruptor. La base, no el panel, decide si se puede encender. Si después deja de
--    cumplirse algo (por ejemplo, baja la precisión), se deja de publicar aunque siga encendido.
-- ------------------------------------------------------------
create or replace function public.auto_publication_blocker() returns text
language plpgsql stable security definer set search_path = '' as $$
declare s public.publication_settings; v jsonb; n int;
begin
  select * into s from public.publication_settings where id;
  if exists (select 1 from public.apify_extraction_config where pilot_until is not null and pilot_ended_at is null) then return 'El piloto de extracción no ha terminado'; end if;
  if not coalesce(s.learning_separated, false) then return 'Falta separar las aprobaciones automáticas del aprendizaje del planificador'; end if;
  v := public.publication_accuracy() -> 'evaluations';
  n := (v ->> 'right')::int + (v ->> 'wrong')::int;
  if n < s.min_sample then return format('Faltan evaluaciones: %s de %s propiedades recomendadas', n, s.min_sample); end if;
  if (v ->> 'precision')::numeric < s.min_precision then return format('Precisión de %s %%; se exige %s %%', floor((v ->> 'precision')::numeric * 100), round(s.min_precision * 100)); end if;
  return null;
end $$;
create or replace function public.set_auto_publication(p_enabled boolean, p_by text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_blocker text := public.auto_publication_blocker();
begin
  if p_enabled and v_blocker is not null then raise exception '%', v_blocker using errcode = 'P0001'; end if;
  update public.publication_settings set auto_enabled = p_enabled, updated_by = p_by, updated_at = now() where id;
  return p_enabled;
end $$;

-- Publica una sola propiedad si TODO se cumple en este instante. false: no se publicó.
create or replace function public.auto_publish_property(p_id uuid, p_rules int) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_settings public.publication_settings; v_property public.properties;
begin
  select * into v_settings from public.publication_settings where id for share;
  if not coalesce(v_settings.auto_enabled, false) or public.auto_publication_blocker() is not null then return false; end if;
  select * into v_property from public.properties p where p.id = p_id and p.needs_review and p.source = 'apify_facebook'
    and cardinality(coalesce(p.import_flags, '{}')) = 0 and p.possible_duplicate_of is null
    and p.price is not null and cardinality(p.images) >= 2 and p.posted_at > now() - interval '7 days' for update;
  if not found then return false; end if;
  if exists (select 1 from public.fb_scraped_posts s where s.target_table = 'properties' and s.target_id = p_id and (s.decision ->> 'recovered')::boolean)
    or exists (select 1 from public.publication_events e where e.property_id = p_id and e.kind = 'reversion') then return false; end if;
  -- La comprobación sigue valiendo: reglas vigentes, mismo anuncio y ni una propiedad nueva
  -- o modificada en todo el catálogo desde que se buscaron repetidas.
  if not exists (select 1 from public.publication_checks c where c.property_id = p_id and c.ready and c.score >= v_settings.min_score
    and c.rules_version = v_settings.rules_version and c.rules_version = p_rules and c.checked_at > now() - interval '15 minutes'
    and c.fingerprint = public.property_fingerprint(v_property) and c.catalog = public.catalog_version()) then return false; end if;
  -- Y una persona no la señaló antes.
  if exists (select 1 from public.publication_events e where e.property_id = p_id and e.kind = 'evaluacion' and e.verdict <> 'correcta'
    and e.id = (select max(x.id) from public.publication_events x where x.property_id = p_id and x.kind = 'evaluacion')) then return false; end if;
  perform set_config('renta.approval', 'aprobacion_automatica', true);
  update public.properties set needs_review = false where id = p_id;
  perform set_config('renta.approval', '', true);
  return true;
end $$;

-- Retira del sitio algo que publicó el sistema: vuelve a pendientes, sin borrar nada, y no se republica solo.
create or replace function public.revert_auto_publication(p_id uuid, p_by text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_kind text; v_advice public.publication_events;
begin
  perform 1 from public.properties where id = p_id and not needs_review for update;
  if not found then return false; end if;
  select e.kind into v_kind from public.publication_events e where e.property_id = p_id and e.kind not in ('recomendacion', 'evaluacion') order by e.id desc limit 1;
  if v_kind is distinct from 'aprobacion_automatica' then return false; end if;
  select * into v_advice from public.publication_events e where e.property_id = p_id and e.kind = 'recomendacion' order by e.id desc limit 1;
  update public.properties set needs_review = true, import_flags = array_append(array_remove(coalesce(import_flags, '{}'), 'revertida'), 'revertida') where id = p_id;
  -- Deja de constar como aprobada: si después se descarta, así debe quedar.
  update public.fb_scraped_posts set review = null, reviewed_at = null where target_table = 'properties' and target_id = p_id;
  insert into public.publication_events (property_id, kind, actor, ready, score, rules_version, verdict) values (p_id, 'reversion', p_by, true, v_advice.score, v_advice.rules_version, 'incorrecta');
  return true;
end $$;

revoke all on function public.log_publication_decision(), public.publish_property(uuid, text, numeric, text, uuid), public.record_recommendations(jsonb, text), public.auto_publication_blocker(),
  public.property_fingerprint(public.properties), public.catalog_version(), public.save_evaluations(jsonb, text, uuid), public.import_evaluations(jsonb, text), public.publication_accuracy(),
  public.set_auto_publication(boolean, text), public.auto_publish_property(uuid, int), public.revert_auto_publication(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.publish_property(uuid, text, numeric, text, uuid) to authenticated;
grant execute on function public.record_recommendations(jsonb, text), public.catalog_version(), public.save_evaluations(jsonb, text, uuid), public.publication_accuracy(), public.auto_publication_blocker(),
  public.set_auto_publication(boolean, text), public.auto_publish_property(uuid, int), public.revert_auto_publication(uuid, text) to service_role;

-- ------------------------------------------------------------
-- 7. Lo ya autorizado en bloque antes de existir este registro, tal como quedó anotado.
-- ------------------------------------------------------------
insert into public.publication_events (property_id, kind, actor, reasons, created_at)
select s.target_id, 'aprobacion_bloque', 'operador', array(select jsonb_array_elements_text(s.decision #> '{revision,motivos}')), (s.decision #>> '{revision,aprobada_at}')::timestamptz
from public.fb_scraped_posts s
where s.target_table = 'properties' and s.decision #>> '{revision,aprobada_por}' = 'operador' and s.decision #>> '{revision,aprobacion}' = 'lote_autorizado'
  and not exists (select 1 from public.publication_events e where e.property_id = s.target_id and e.kind = 'aprobacion_bloque');
