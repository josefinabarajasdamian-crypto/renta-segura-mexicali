-- VERIFICACIÓN del respaldo más reciente (apify_backup.*) contra las tablas
-- vivas. Ejecutar justo después de backup_apify_sync.sql y ANTES de la
-- migración: compara conteo y huella (md5 del contenido de cada fila) de
-- properties, demands, import_requests (y de las tablas de extracción si ya
-- existen). Lanza una excepción si alguna difiere; no modifica nada.
-- Después de migrar o de que lleguen datos nuevos, las huellas cambian a
-- propósito: esta prueba solo es válida inmediatamente tras el respaldo.
do $$
declare
  t text;
  suffix text;
  live record;
  bak record;
  checked int := 0;
begin
  select substring(table_name from 'properties_(.*)') into suffix
    from information_schema.tables
   where table_schema = 'apify_backup' and table_name like 'properties\_%'
   order by table_name desc limit 1;
  if suffix is null then
    raise exception 'No hay respaldo en apify_backup: ejecuta primero backup_apify_sync.sql';
  end if;

  foreach t in array array['properties', 'demands', 'import_requests', 'fb_scraped_posts', 'fb_group_checkpoints', 'apify_sync_runs'] loop
    continue when to_regclass('public.' || t) is null;
    if to_regclass(format('apify_backup.%I', t || '_' || suffix)) is null then
      raise exception 'Falta el respaldo apify_backup.% (¿respaldo parcial?)', t || '_' || suffix;
    end if;
    execute format('select count(*) as n, coalesce(md5(string_agg(x::text, '','' order by x::text)), '''') as h from public.%I x', t) into live;
    execute format('select count(*) as n, coalesce(md5(string_agg(x::text, '','' order by x::text)), '''') as h from apify_backup.%I x', t || '_' || suffix) into bak;
    if live.n <> bak.n or live.h <> bak.h then
      raise exception 'El respaldo de % NO coincide (vivo % filas, respaldo % filas)', t, live.n, bak.n;
    end if;
    raise notice 'ok - respaldo de % verificado (% filas, huella idéntica)', t, live.n;
    checked := checked + 1;
  end loop;
  raise notice 'Respaldo % verificado: % tablas', suffix, checked;
end $$;
