-- RESTAURACIÓN NO DESTRUCTIVA desde un respaldo de backup_apify_sync.sql.
-- Solo INSERTA filas que falten (por id); nunca borra ni sobrescribe.
-- 1. Cambia v_suffix por el sufijo del respaldo (p. ej. '20261128_2215').
-- 2. Ejecuta en Supabase → SQL Editor.
do $$
declare
  v_suffix text := 'CAMBIAR_SUFIJO';
  t text;
  n bigint;
begin
  if v_suffix = 'CAMBIAR_SUFIJO' then
    raise exception 'Indica el sufijo del respaldo en v_suffix';
  end if;
  -- Orden: primero las tablas referenciadas.
  foreach t in array array['apify_sync_runs', 'import_requests', 'fb_group_checkpoints', 'fb_scraped_posts', 'properties', 'demands'] loop
    if to_regclass('apify_backup.' || t || '_' || v_suffix) is null or to_regclass('public.' || t) is null then
      raise notice 'Se omite % (sin respaldo o sin tabla)', t;
      continue;
    end if;
    if t = 'fb_group_checkpoints' then
      execute format('insert into public.%I select * from apify_backup.%I on conflict (group_key) do nothing', t, t || '_' || v_suffix);
    else
      execute format('insert into public.%I select * from apify_backup.%I on conflict (id) do nothing', t, t || '_' || v_suffix);
    end if;
    get diagnostics n = row_count;
    raise notice '%: % fila(s) restauradas', t, n;
  end loop;
end $$;
