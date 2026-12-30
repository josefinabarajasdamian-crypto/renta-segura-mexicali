-- Huellas de fotos en un solo lugar. Cada foto guardada tiene una fila con su huella; las
-- propiedades la reciben de ahí. Lo mantiene la base, así que vale para cualquier vía de
-- entrada: importada, recuperada, registrada a mano o con fotos cambiadas.
--
-- Requiere 20270105120000. Idempotente. No borra ni publica nada, y no toca el planificador.
--
-- Nace EN ESPERA: calcula y guarda huellas, pero no se las entrega a las propiedades ni
-- cambia cómo se detectan repetidas. Así no altera las estadísticas de un piloto en curso.
-- Se activa con release_photo_rules(), solo por mantenimiento.
do $$ begin
  if to_regprocedure('public.publication_accuracy()') is null then
    raise exception 'Falta aplicar 20270105120000_publication_review.sql';
  end if;
end $$;

alter table public.publication_settings add column if not exists photo_rules_enabled boolean not null default false;
create or replace function public.photo_rules_enabled() returns boolean
language sql stable security definer set search_path = '' as $$ select coalesce((select s.photo_rules_enabled from public.publication_settings s), false) $$;

create table if not exists public.image_fingerprints (
  url text primary key,
  -- lisa: la foto se leyó, pero es un color liso y coincidiría con cualquier otra.
  status text not null default 'pendiente' check (status in ('pendiente', 'lista', 'lisa')),
  hash text check (hash ~ '^[0-9a-f]{16}$'),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  created_at timestamptz not null default now(),
  computed_at timestamptz,
  check ((status = 'lista') = (hash is not null))
);
create index if not exists image_fingerprints_pending_idx on public.image_fingerprints (next_attempt_at) where status = 'pendiente';
create index if not exists properties_images_idx on public.properties using gin (images);
alter table public.image_fingerprints enable row level security;
revoke all on public.image_fingerprints from public, anon, authenticated, service_role;
grant select on public.image_fingerprints to service_role;

alter table public.properties add column if not exists photos_state text not null default 'lista' check (photos_state in ('pendiente', 'por_comparar', 'lista'));
comment on column public.properties.photos_state is 'pendiente: falta la huella de alguna foto | por_comparar: ya las tiene, falta buscar repetidas | lista';
create index if not exists properties_photos_state_idx on public.properties (created_at) where photos_state = 'por_comparar';

-- Solo fotos del almacén propio: el servidor nunca descarga una dirección que alguien haya escrito.
create or replace function public.is_stored_photo(p_url text) returns boolean
language sql immutable set search_path = '' as $$ select p_url ~ '^https://[^/]+/storage/v1/object/public/property-images/[^/?#]+$' $$;

-- ------------------------------------------------------------
-- 1. image_phashes y photos_state salen SIEMPRE del registro; lo que mande quien escribe se ignora.
-- ------------------------------------------------------------
create or replace function public.sync_property_photos() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_pending boolean; v_internal boolean := current_setting('renta.photos', true) = '1';
begin
  insert into public.image_fingerprints (url) select distinct u from unnest(new.images) u where public.is_stored_photo(u) on conflict do nothing;
  -- En espera, la propiedad queda tal como la escribió quien la guardó.
  if not public.photo_rules_enabled() then new.photos_state := 'lista'; return new; end if;
  select coalesce(array_agg(f.hash order by i.n) filter (where f.hash is not null), '{}'), coalesce(bool_or(f.status = 'pendiente'), false)
  into new.image_phashes, v_pending
  from unnest(new.images) with ordinality i (url, n) join public.image_fingerprints f on f.url = i.url;
  new.photos_state := case
    when v_pending then 'pendiente'
    when cardinality(new.image_phashes) = 0 then 'lista'
    -- La importación ya comparó con el catálogo antes de guardar.
    when tg_op = 'INSERT' then case when new.source = 'apify_facebook' then 'lista' else 'por_comparar' end
    when new.images is distinct from old.images or new.image_phashes is distinct from old.image_phashes or old.photos_state = 'pendiente' then 'por_comparar'
    when v_internal then new.photos_state
    else old.photos_state end;
  return new;
end $$;
create or replace trigger properties_sync_photos before insert or update of images, image_phashes, photos_state on public.properties
  for each row execute function public.sync_property_photos();

-- ------------------------------------------------------------
-- 2. Trabajo pendiente: se toma por tandas y sin que dos procesos repitan la misma foto. Al
--    tomarla ya queda programado su reintento (5 min, 10, 20… hasta 1 día): si el proceso
--    muere o la foto no se puede leer, vuelve sola y no detiene a las demás.
-- ------------------------------------------------------------
create or replace function public.claim_image_fingerprints(p_limit int) returns setof text
language sql security definer set search_path = '' as $$
  update public.image_fingerprints f set attempts = f.attempts + 1, next_attempt_at = now() + least(interval '1 day', interval '5 minutes' * power(2, least(f.attempts, 10)))
  where f.url in (
    select x.url from public.image_fingerprints x
    where x.status = 'pendiente' and x.next_attempt_at <= now() and exists (select 1 from public.properties p where p.images @> array[x.url])
    order by x.next_attempt_at limit least(greatest(p_limit, 1), 50) for update skip locked)
  returning f.url
$$;

-- p_rows: [{url, hash}] lista · [{url, plain: true}] lisa · [{url, error}] sigue pendiente.
-- Una huella ya calculada no se vuelve a escribir.
create or replace function public.save_image_fingerprints(p_rows jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_done text[];
begin
  with saved as (
    insert into public.image_fingerprints as f (url, status, hash, last_error, computed_at)
    select distinct on (r.url) r.url, case when r.hash is not null then 'lista' when r.plain then 'lisa' else 'pendiente' end, r.hash,
      case when r.hash is null and not coalesce(r.plain, false) then left(r.error, 200) end, case when r.hash is not null or r.plain then now() end
    from jsonb_to_recordset(p_rows) as r (url text, hash text, plain boolean, error text) where public.is_stored_photo(r.url) order by r.url
    on conflict (url) do update set status = excluded.status, hash = excluded.hash, last_error = excluded.last_error, computed_at = excluded.computed_at
      where f.status = 'pendiente'
    returning f.url, f.status
  ) select coalesce(array_agg(s.url) filter (where s.status <> 'pendiente'), '{}') into v_done from saved s;
  if public.photo_rules_enabled() then update public.properties set photos_state = photos_state where images && v_done; end if;
  return cardinality(v_done);
end $$;

-- ------------------------------------------------------------
-- 3. Repetidas: se busca en TODO el catálogo. Quién es la misma lo decide el comparador de siempre.
-- ------------------------------------------------------------
create or replace function public.similar_photo_properties(p_hashes text[], p_exclude uuid default null, p_before timestamptz default null) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select p.id from public.properties p cross join lateral unnest(p.image_phashes) h (hash) join unnest(p_hashes) c (hash)
    on bit_count(('x' || h.hash)::bit(64) # ('x' || c.hash)::bit(64)) <= 5
  where public.photo_rules_enabled() and p.id is distinct from p_exclude and (p_before is null or p.created_at <= p_before)
  group by p.id order by count(distinct c.hash) desc, p.id limit 60
$$;

-- Termina la comparación de una propiedad. Un borrador recibe el aviso de siempre; a una ya
-- publicada solo se le anota con cuál coincide. false: sus fotos cambiaron mientras tanto.
create or replace function public.finish_photo_check(p_id uuid, p_hashes text[], p_duplicate uuid default null) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_found boolean;
begin
  perform set_config('renta.photos', '1', true);
  update public.properties p set photos_state = 'lista', possible_duplicate_of = coalesce(p.possible_duplicate_of, p_duplicate),
    import_flags = case when p_duplicate is not null and p.needs_review and not 'posible_repetida' = any (coalesce(p.import_flags, '{}'))
      then array_append(coalesce(p.import_flags, '{}'), 'posible_repetida') else p.import_flags end
  where p.id = p_id and p.photos_state = 'por_comparar' and p.image_phashes = p_hashes;
  v_found := found;
  perform set_config('renta.photos', '', true);
  return v_found;
end $$;

-- Fin de la espera: entrega las huellas guardadas y deja por comparar las que cambian.
create or replace function public.release_photo_rules() returns integer
language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  update public.publication_settings set photo_rules_enabled = true where id;
  update public.properties set photos_state = photos_state where cardinality(images) > 0;
  get diagnostics v_count = row_count;
  return v_count;
end $$;

-- ------------------------------------------------------------
-- 4. Reloj propio, aparte del de la extracción. Sin nada pendiente no llama a nadie.
-- ------------------------------------------------------------
alter table public.extraction_ticks drop constraint if exists extraction_ticks_purpose_check;
alter table public.extraction_ticks add constraint extraction_ticks_purpose_check check (purpose in ('trabajo', 'prueba', 'fotos'));

create or replace function public.photo_work_waiting() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.properties where photos_state = 'por_comparar')
    or exists (select 1 from public.image_fingerprints f where f.status = 'pendiente' and f.next_attempt_at <= now() and exists (select 1 from public.properties p where p.images @> array[f.url]))
$$;
create or replace function public.fire_photo_tick() returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_token text := gen_random_uuid()::text || gen_random_uuid()::text; v_app text := (select app_url from public.apify_extraction_config);
begin
  if v_app is null or to_regnamespace('net') is null or not public.photo_work_waiting() then return false; end if;
  insert into public.extraction_ticks (token_hash, purpose) values (encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), 'fotos');
  execute 'select net.http_post(url := $1, body := $2, headers := $3, timeout_milliseconds := 60000)'
    using v_app || '/api/cron/photos', jsonb_build_object('token', v_token), '{"Content-Type": "application/json"}'::jsonb;
  return true;
end $$;
do $$ begin
  -- Minutos 3, 8, 13…: nunca a la vez que el de la extracción (7) ni el del piloto (5).
  if to_regclass('cron.job') is not null then perform cron.schedule('renta-segura-huellas', '3-58/5 * * * *', 'select public.fire_photo_tick()'); end if;
end $$;

revoke all on function public.is_stored_photo(text), public.sync_property_photos(), public.claim_image_fingerprints(int), public.save_image_fingerprints(jsonb), public.similar_photo_properties(text[], uuid, timestamptz),
  public.finish_photo_check(uuid, text[], uuid), public.photo_rules_enabled(), public.release_photo_rules(), public.photo_work_waiting(), public.fire_photo_tick() from public, anon, authenticated, service_role;
grant execute on function public.claim_image_fingerprints(int), public.save_image_fingerprints(jsonb), public.similar_photo_properties(text[], uuid, timestamptz), public.finish_photo_check(uuid, text[], uuid) to service_role;

-- ------------------------------------------------------------
-- 5. Lo que ya existe: se conservan las huellas calculadas y el resto queda en cola.
-- ------------------------------------------------------------
insert into public.image_fingerprints (url, status, hash, computed_at)
select distinct on (u.url) u.url, 'lista', u.hash, now()
from public.properties p cross join lateral unnest(p.images, p.image_phashes) u (url, hash)
-- Con la misma cantidad se sabe qué huella es de qué foto; si no, se vuelven a calcular.
where cardinality(p.images) = cardinality(p.image_phashes) and public.is_stored_photo(u.url) and u.hash ~ '^[0-9a-f]{16}$'
order by u.url on conflict do nothing;
insert into public.image_fingerprints (url) select distinct u from public.properties p, unnest(p.images) u where public.is_stored_photo(u) on conflict do nothing;

notify pgrst, 'reload schema';
