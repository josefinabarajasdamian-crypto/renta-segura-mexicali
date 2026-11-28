-- Reversión de 20261128_apify_incremental_sync.sql
-- ANTES: desactiva el Schedule en Apify y vuelve a desplegar la versión
-- anterior del código (el webhook nuevo depende de estas tablas).
-- No toca properties/demands: lo ya publicado se conserva.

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

drop index if exists public.import_requests_apify_run_id_unique;
alter table public.import_requests drop column if exists apify_run_id;
