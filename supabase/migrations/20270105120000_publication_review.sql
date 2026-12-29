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
  kind text not null check (kind in ('recomendacion', 'aprobacion_individual', 'aprobacion_bloque', 'aprobacion_automatica', 'aprobacion_sin_origen', 'descarte', 'reversion')),
  actor text not null,
  ready boolean,
  score smallint check (score between 0 and 100),
  reasons text[] not null default '{}',
  checks jsonb,
  rules_version int,
  batch_id uuid,
  created_at timestamptz not null default now(),
  check (kind <> 'recomendacion' or (ready is not null and score is not null and rules_version is not null))
);
create index if not exists publication_events_property_idx on public.publication_events (property_id, id desc);
comment on column public.publication_events.kind is 'aprobacion_sin_origen: publicada fuera del panel (mantenimiento); no cuenta para medir la precisión';

create table if not exists public.publication_settings (
  id boolean primary key default true check (id),
  auto_enabled boolean not null default false,
  min_score smallint not null default 80 check (min_score between 80 and 100),
  -- Mientras sea false, el planificador contaría una aprobación automática como humana.
  -- Lo pondrá en true la migración que separe ese aprendizaje.
  learning_separated boolean not null default false,
  updated_by text,
  updated_at timestamptz not null default now()
);
insert into public.publication_settings default values on conflict do nothing;

alter table public.publication_events enable row level security;
alter table public.publication_settings enable row level security;
revoke all on public.publication_events, public.publication_settings from public, anon, authenticated, service_role;
grant select on public.publication_events, public.publication_settings to service_role;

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
-- 3. Recomendaciones de la simulación. Solo se anota lo que cambió.
-- ------------------------------------------------------------
create or replace function public.record_recommendations(p_rows jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  insert into public.publication_events (property_id, kind, actor, ready, score, reasons, checks, rules_version)
  select r.property_id, 'recomendacion', 'sistema', r.ready, r.score, r.reasons, r.checks, r.rules_version
  from jsonb_to_recordset(p_rows) as r (property_id uuid, ready boolean, score smallint, reasons text[], checks jsonb, rules_version int)
  join public.properties p on p.id = r.property_id and p.needs_review
  left join lateral (select e.* from public.publication_events e where e.property_id = r.property_id and e.kind = 'recomendacion' order by e.id desc limit 1) l on true
  where l.id is null or (l.ready, l.score, l.reasons, l.rules_version) is distinct from (r.ready, r.score, r.reasons, r.rules_version);
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- ------------------------------------------------------------
-- 4. Interruptor. La base, no el panel, decide si se puede encender.
-- ------------------------------------------------------------
create or replace function public.auto_publication_blocker() returns text
language sql stable security definer set search_path = '' as $$
  select case
    when exists (select 1 from public.apify_extraction_config where pilot_until is not null and pilot_ended_at is null) then 'El piloto de extracción no ha terminado'
    when not exists (select 1 from public.publication_settings where learning_separated) then 'Falta separar las aprobaciones automáticas del aprendizaje del planificador'
  end
$$;
create or replace function public.set_auto_publication(p_enabled boolean, p_by text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_blocker text := public.auto_publication_blocker();
begin
  if p_enabled and v_blocker is not null then raise exception '%', v_blocker using errcode = 'P0001'; end if;
  update public.publication_settings set auto_enabled = p_enabled, updated_by = p_by, updated_at = now() where id;
  return p_enabled;
end $$;

-- Publica una sola propiedad si TODO se cumple en este instante. false: no se publicó.
create or replace function public.auto_publish_property(p_id uuid) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_settings public.publication_settings; v_last public.publication_events;
begin
  select * into v_settings from public.publication_settings where id for share;
  if not coalesce(v_settings.auto_enabled, false) or public.auto_publication_blocker() is not null then return false; end if;
  perform 1 from public.properties p where p.id = p_id and p.needs_review and p.source = 'apify_facebook'
    and cardinality(coalesce(p.import_flags, '{}')) = 0 and p.possible_duplicate_of is null
    and p.price is not null and cardinality(p.images) >= 2 and p.posted_at > now() - interval '7 days' for update;
  if not found then return false; end if;
  if exists (select 1 from public.fb_scraped_posts s where s.target_table = 'properties' and s.target_id = p_id and (s.decision ->> 'recovered')::boolean)
    or exists (select 1 from public.publication_events e where e.property_id = p_id and e.kind = 'reversion') then return false; end if;
  select * into v_last from public.publication_events e where e.property_id = p_id and e.kind = 'recomendacion' order by e.id desc limit 1;
  if v_last.ready is not true or v_last.score < v_settings.min_score then return false; end if;
  perform set_config('renta.approval', 'aprobacion_automatica', true);
  update public.properties set needs_review = false where id = p_id;
  perform set_config('renta.approval', '', true);
  return true;
end $$;

-- Retira del sitio algo que publicó el sistema: vuelve a pendientes, sin borrar nada, y no se republica solo.
create or replace function public.revert_auto_publication(p_id uuid, p_by text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_kind text;
begin
  perform 1 from public.properties where id = p_id and not needs_review for update;
  if not found then return false; end if;
  select e.kind into v_kind from public.publication_events e where e.property_id = p_id and e.kind <> 'recomendacion' order by e.id desc limit 1;
  if v_kind is distinct from 'aprobacion_automatica' then return false; end if;
  update public.properties set needs_review = true, import_flags = array_append(array_remove(coalesce(import_flags, '{}'), 'revertida'), 'revertida') where id = p_id;
  -- Deja de constar como aprobada: si después se descarta, así debe quedar.
  update public.fb_scraped_posts set review = null, reviewed_at = null where target_table = 'properties' and target_id = p_id;
  insert into public.publication_events (property_id, kind, actor) values (p_id, 'reversion', p_by);
  return true;
end $$;

revoke all on function public.log_publication_decision(), public.publish_property(uuid, text, numeric, text, uuid), public.record_recommendations(jsonb), public.auto_publication_blocker(),
  public.set_auto_publication(boolean, text), public.auto_publish_property(uuid), public.revert_auto_publication(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.publish_property(uuid, text, numeric, text, uuid) to authenticated;
grant execute on function public.record_recommendations(jsonb), public.auto_publication_blocker(), public.set_auto_publication(boolean, text), public.auto_publish_property(uuid), public.revert_auto_publication(uuid, text) to service_role;

-- ------------------------------------------------------------
-- 5. Lo ya autorizado en bloque antes de existir este registro, tal como quedó anotado.
-- ------------------------------------------------------------
insert into public.publication_events (property_id, kind, actor, reasons, created_at)
select s.target_id, 'aprobacion_bloque', 'operador', array(select jsonb_array_elements_text(s.decision #> '{revision,motivos}')), (s.decision #>> '{revision,aprobada_at}')::timestamptz
from public.fb_scraped_posts s
where s.target_table = 'properties' and s.decision #>> '{revision,aprobada_por}' = 'operador' and s.decision #>> '{revision,aprobacion}' = 'lote_autorizado'
  and not exists (select 1 from public.publication_events e where e.property_id = s.target_id and e.kind = 'aprobacion_bloque');
