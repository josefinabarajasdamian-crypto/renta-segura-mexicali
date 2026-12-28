-- RESPALDO NO DESTRUCTIVO de la extracción incremental (y de las tablas
-- que toca). Ejecutar en Supabase → SQL Editor ANTES de la migración y
-- antes de cualquier reversión. Crea copias en el esquema privado
-- apify_backup (no expuesto por la API: PostgREST solo publica "public").
-- No borra ni modifica nada.

create schema if not exists apify_backup;
revoke all on schema apify_backup from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then execute 'revoke all on schema apify_backup from anon'; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then execute 'revoke all on schema apify_backup from authenticated'; end if;
end $$;

do $$
declare
  suffix text := to_char(now() at time zone 'utc', 'YYYYMMDD_HH24MI');
  t text;
begin
  foreach t in array array[
    'properties', 'demands', 'import_requests',
    'fb_scraped_posts', 'fb_group_checkpoints', 'apify_sync_runs',
    -- Centro de control. apify_accounts solo tiene referencias: las credenciales quedan en Vault.
    'apify_accounts', 'apify_extraction_config', 'fb_groups', 'extraction_plans'
  ] loop
    if to_regclass('public.' || t) is not null then
      execute format('create table apify_backup.%I as table public.%I', t || '_' || suffix, t);
      raise notice 'Respaldo: apify_backup.%', t || '_' || suffix;
    end if;
  end loop;
end $$;

-- Ver respaldos disponibles:
-- select table_name from information_schema.tables where table_schema = 'apify_backup' order by 1;
