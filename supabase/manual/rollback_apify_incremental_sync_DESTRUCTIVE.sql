-- ⚠️ DESTRUCTIVO — NO es el procedimiento de reversión normal.
-- Elimina la cola, el historial y los checkpoints. Úsalo solo si se decide
-- abandonar la funcionalidad por completo y DESPUÉS de:
--   1. ejecutar supabase/manual/backup_apify_sync.sql
--   2. seguir docs/operacion/respaldo-y-reversion.md (reversión no destructiva)
-- Vive fuera de supabase/migrations/ a propósito: la CLI de Supabase aplica
-- automáticamente todo lo que hay ahí.
-- No toca filas de properties/demands (lo publicado se conserva).

drop function if exists public.begin_apify_sync_run(text, text);
drop function if exists public.acquire_apify_sync_lock(text, text, integer);
drop function if exists public.release_apify_sync_lock(text, text);
drop function if exists public.ingest_fb_scraped_posts(uuid, jsonb);
drop function if exists public.claim_fb_scraped_posts(text, integer, integer);
drop function if exists public.complete_fb_scraped_posts(text, jsonb, integer);
drop function if exists public.advance_fb_group_checkpoints(uuid, jsonb);
drop function if exists public.fail_fb_group_checkpoints(uuid, text[], text);

drop table if exists public.fb_scraped_posts;
drop table if exists public.fb_group_checkpoints;
drop table if exists public.apify_sync_locks;
drop table if exists public.apify_sync_runs;

drop function if exists public.block_fb_group_recovery(text);
drop function if exists public.resolve_import_request(text, timestamptz, text, text[]);
drop function if exists public.purge_fb_scraped_posts_raw(integer);

drop index if exists public.import_requests_apify_run_id_unique;
drop index if exists public.import_requests_launching_idx;
drop index if exists public.import_requests_recovery_idx;
drop index if exists public.properties_source_post_key_unique;
drop index if exists public.demands_source_post_key_unique;
alter table public.import_requests drop constraint if exists import_requests_kind_check;
alter table public.import_requests drop constraint if exists import_requests_status_check;
alter table public.import_requests
  drop column if exists apify_run_id,
  drop column if exists kind,
  drop column if exists status,
  drop column if exists group_key,
  drop column if exists requested_input,
  drop column if exists completed_at;
alter table public.properties drop column if exists source_post_key;
alter table public.demands drop column if exists source_post_key;
