# Respaldo, restauración y reversión — extracción incremental de Apify

Este procedimiento **no es destructivo**: conserva la cola (`fb_scraped_posts`), el historial (`apify_sync_runs`), los checkpoints (`fb_group_checkpoints`) y las solicitudes (`import_requests`).

## 1. Respaldo (antes de migrar y antes de revertir)

1. En Supabase → SQL Editor, ejecuta `supabase/manual/backup_apify_sync.sql`.
2. El script copia `properties`, `demands`, `import_requests` y, si ya existen, las tablas de extracción al esquema privado `apify_backup` con sufijo `AAAAMMDD_HHMI`.
   - Ese esquema no está expuesto por la API de Supabase, que solo publica `public`.
   - Se revocan los permisos de `anon` y `authenticated` sobre él.
3. Para ver los respaldos disponibles:
   ```sql
   select table_name from information_schema.tables where table_schema = 'apify_backup' order by 1;
   ```
4. Respaldo adicional recomendado: el respaldo diario del plan de Supabase, si tu plan lo incluye, o un `pg_dump` con la cadena de conexión del proyecto. No se incluye aquí porque requiere credenciales.

## 2. Restauración

- Usa `supabase/manual/restore_apify_sync.sql`: edita `v_suffix` con el sufijo del respaldo y ejecútalo.
- **Solo inserta filas que falten** (`on conflict do nothing`). Nunca borra ni sobrescribe, así que se puede ejecutar varias veces sin riesgo.

## 3. Reversión NO destructiva (procedimiento normal)

1. **Apify → Schedules**: desactiva el Schedule. Esto corta el gasto de inmediato.
2. **Variables de Vercel**: si se activó la recuperación automática, pon `APIFY_RECOVERY_ENABLED=0`.
3. **Vercel → Deployments**: haz *Instant Rollback* al deployment de producción anterior, o un revert del merge en `main`.
4. **Base de datos: no tocar nada.** El código anterior es compatible con el esquema nuevo:
   - las columnas nuevas de `import_requests` tienen valores por defecto (`kind='manual'`, `status='linked'`);
   - `properties.source_post_key` y `demands.source_post_key` aceptan `NULL`;
   - las tablas nuevas simplemente quedan sin uso. Se probó aplicando la migración sobre el `schema.sql` actual.
5. Para reactivar: vuelve a desplegar la rama o el merge y reactiva el Schedule. La cola y los checkpoints siguen donde estaban.

## 4. Reversión destructiva (solo si se abandona la funcionalidad)

- `supabase/manual/rollback_apify_incremental_sync_DESTRUCTIVE.sql` elimina las tablas, funciones y columnas nuevas.
- Úsalo **solo después** del paso 1 (respaldo) y del paso 3 (código revertido).
- Está fuera de `supabase/migrations/` a propósito: la CLI de Supabase aplica automáticamente todo lo que hay en ese directorio.
- Se probó en Postgres aislado: conserva `properties`/`demands` y el respaldo, y la migración se puede volver a aplicar limpia después.
