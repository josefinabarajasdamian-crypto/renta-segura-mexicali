-- Aserciones de la migración (falla con excepción si algo no cuadra).
\set ON_ERROR_STOP 1

create or replace function pg_temp.check(cond boolean, msg text) returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then raise exception 'FAIL: %', msg; end if;
  raise notice 'ok - %', msg;
end $$;

-- 1. Idempotencia del webhook
do $$
declare r record; r2 record;
begin
  select * into r from begin_apify_sync_run('run-1', 'ACTOR.RUN.SUCCEEDED');
  perform pg_temp.check(r.proceed and r.reason = 'new', 'primera entrega del webhook procede');
  select * into r2 from begin_apify_sync_run('run-1', 'ACTOR.RUN.SUCCEEDED');
  perform pg_temp.check(not r2.proceed and r2.reason = 'in_progress', 'entrega duplicada en curso se omite');
  update apify_sync_runs set status = 'succeeded' where id = r.run_id;
  select * into r2 from begin_apify_sync_run('run-1', 'ACTOR.RUN.SUCCEEDED');
  perform pg_temp.check(not r2.proceed and r2.reason = 'already_processed', 'entrega duplicada ya completada se omite');
  perform pg_temp.check((select webhook_deliveries from apify_sync_runs where id = r.run_id) = 3, 'se cuentan las entregas');
  update apify_sync_runs set status = 'failed' where id = r.run_id;
  select * into r2 from begin_apify_sync_run('run-1', 'ACTOR.RUN.SUCCEEDED');
  perform pg_temp.check(r2.proceed and r2.reason = 'retry', 'corrida fallida se puede reintentar');
  update apify_sync_runs set status = 'running', started_at = now() - interval '10 minutes' where id = r.run_id;
  select * into r2 from begin_apify_sync_run('run-1', 'ACTOR.RUN.SUCCEEDED');
  perform pg_temp.check(r2.proceed and r2.reason = 'retry', 'corrida abandonada (running viejo) se recupera');
end $$;

-- 2. Ingesta / deduplicación
do $$
declare v_run uuid; n_new int; n_unch int; n_upd int; v_status text;
begin
  select run_id into v_run from begin_apify_sync_run('run-2', null);
  select count(*) filter (where action = 'new') into n_new from ingest_fb_scraped_posts(v_run, '[
    {"dedup_key":"fb:1","fb_post_id":"1","canonical_url":"https://www.facebook.com/groups/a/posts/1","fingerprint":"fpA","content_hash":"h1","group_key":"g:a","posted_at":"2026-11-28T10:00:00Z","raw":{"text":"uno"}},
    {"dedup_key":"fb:2","fb_post_id":"2","canonical_url":"https://www.facebook.com/groups/a/posts/2","fingerprint":"fpB","content_hash":"h2","group_key":"g:a","posted_at":"2026-11-28T10:05:00Z","raw":{"text":"dos"}},
    {"dedup_key":"fb:2","fb_post_id":"2","canonical_url":"https://www.facebook.com/groups/a/posts/2","fingerprint":"fpB","content_hash":"h2","group_key":"g:a","posted_at":"2026-11-28T10:05:00Z","raw":{"text":"dos"}},
    {"dedup_key":"fb:3","fb_post_id":"3","canonical_url":null,"fingerprint":"fpC","content_hash":"h3","group_key":"g:b","posted_at":"2026-11-28T09:00:00Z","raw":{"text":"tres"}}
  ]'::jsonb);
  perform pg_temp.check(n_new = 3, 'primera extracción: 3 nuevas (repetida dentro del lote colapsa)');
  perform pg_temp.check((select count(*) from fb_scraped_posts) = 3, 'solo 3 filas');

  select count(*) filter (where action = 'unchanged') into n_unch from ingest_fb_scraped_posts(v_run, '[
    {"dedup_key":"fb:1","fb_post_id":"1","canonical_url":null,"fingerprint":"fpA","content_hash":"h1","group_key":"g:a","posted_at":"2026-11-28T10:00:00Z","raw":{}},
    {"dedup_key":"fb:2","fb_post_id":"2","canonical_url":null,"fingerprint":"fpB","content_hash":"h2","group_key":"g:a","posted_at":"2026-11-28T10:05:00Z","raw":{}},
    {"dedup_key":"fb:3","fb_post_id":"3","canonical_url":null,"fingerprint":"fpC","content_hash":"h3","group_key":"g:b","posted_at":"2026-11-28T09:00:00Z","raw":{}}
  ]'::jsonb);
  perform pg_temp.check(n_unch = 3, 'segunda extracción sin cambios: 3 omitidas');

  -- Sin id de Facebook pero misma URL canónica → misma publicación.
  select count(*) filter (where action = 'unchanged') into n_unch from ingest_fb_scraped_posts(v_run, '[
    {"dedup_key":"url:https://www.facebook.com/groups/a/posts/1","fb_post_id":null,"canonical_url":"https://www.facebook.com/groups/a/posts/1","fingerprint":"fpA","content_hash":"h1","group_key":"g:a","posted_at":null,"raw":{}}
  ]'::jsonb);
  perform pg_temp.check(n_unch = 1, 'URL canónica resuelve al registro existente (sin id)');

  -- Publicación modificada
  update fb_scraped_posts set status = 'saved', target_table = 'properties', target_id = gen_random_uuid() where fb_post_id = '1';
  select count(*) filter (where action = 'updated') into n_upd from ingest_fb_scraped_posts(v_run, '[
    {"dedup_key":"fb:1","fb_post_id":"1","canonical_url":null,"fingerprint":"fpA2","content_hash":"h1-v2","group_key":"g:a","posted_at":"2026-11-28T10:00:00Z","raw":{"text":"uno editado"}}
  ]'::jsonb);
  perform pg_temp.check(n_upd = 1, 'publicación modificada detectada');
  select status into v_status from fb_scraped_posts where fb_post_id = '1';
  perform pg_temp.check(v_status = 'pending' and (select is_update from fb_scraped_posts where fb_post_id = '1'), 'modificada vuelve a la cola como actualización');
  perform pg_temp.check((select raw->>'text' from fb_scraped_posts where fb_post_id = '1') = 'uno editado', 'se guarda el contenido nuevo');
end $$;

-- 3. Cola: claim / complete / reintentos
do $$
declare n int; v_id uuid; v_hash text;
begin
  update fb_scraped_posts set status = 'pending', is_update = false;
  select count(*) into n from claim_fb_scraped_posts('H1', 10, 120);
  perform pg_temp.check(n = 3, 'claim toma las 3 pendientes');
  select count(*) into n from claim_fb_scraped_posts('H2', 10, 120);
  perform pg_temp.check(n = 0, 'otra ejecución no toma las ya tomadas');

  select id, content_hash into v_id, v_hash from fb_scraped_posts where fb_post_id = '2';
  perform complete_fb_scraped_posts('H1', jsonb_build_array(jsonb_build_object(
    'id', v_id, 'claimed_hash', v_hash, 'result', 'saved', 'target_table', 'demands', 'target_id', gen_random_uuid())), 5);
  perform pg_temp.check((select status from fb_scraped_posts where id = v_id) = 'saved', 'complete marca saved');

  -- holder ajeno no puede cerrar
  select id, content_hash into v_id, v_hash from fb_scraped_posts where fb_post_id = '3';
  select complete_fb_scraped_posts('OTRO', jsonb_build_array(jsonb_build_object('id', v_id, 'claimed_hash', v_hash, 'result', 'saved')), 5) into n;
  perform pg_temp.check(n = 0, 'un holder ajeno no puede cerrar el trabajo de otro');

  -- reintento con espera progresiva
  perform complete_fb_scraped_posts('H1', jsonb_build_array(jsonb_build_object(
    'id', v_id, 'claimed_hash', v_hash, 'result', 'retry', 'error', 'Gemini 503', 'retry_in_seconds', 300)), 5);
  perform pg_temp.check((select status = 'pending' and attempts = 1 and next_attempt_at > now() from fb_scraped_posts where id = v_id),
    'error temporal: vuelve a pending con espera');
  select count(*) into n from claim_fb_scraped_posts('H3', 10, 120) c where c.id = v_id;
  perform pg_temp.check(n = 0, 'no se reintenta antes de su next_attempt_at');

  update fb_scraped_posts set attempts = 4, next_attempt_at = null, status = 'pending' where id = v_id;
  perform claim_fb_scraped_posts('H4', 10, 120);
  perform complete_fb_scraped_posts('H4', jsonb_build_array(jsonb_build_object(
    'id', v_id, 'claimed_hash', v_hash, 'result', 'retry', 'error', 'Gemini 503', 'retry_in_seconds', 300)), 5);
  perform pg_temp.check((select status from fb_scraped_posts where id = v_id) = 'error', 'agotados los intentos queda en error');

  -- deferred (sin turno de Gemini) vuelve a pending sin gastar intento
  select id, content_hash into v_id, v_hash from fb_scraped_posts where fb_post_id = '1';
  perform complete_fb_scraped_posts('H1', jsonb_build_array(jsonb_build_object('id', v_id, 'claimed_hash', v_hash, 'result', 'deferred')), 5);
  perform pg_temp.check((select status = 'pending' and attempts = 0 from fb_scraped_posts where id = v_id), 'deferred no consume intento');

  -- contenido cambia mientras se procesa → no se cierra
  perform claim_fb_scraped_posts('H5', 10, 120);
  update fb_scraped_posts set content_hash = 'cambio-en-vuelo' where id = v_id;
  perform complete_fb_scraped_posts('H5', jsonb_build_array(jsonb_build_object('id', v_id, 'claimed_hash', v_hash, 'result', 'saved',
    'target_table', 'properties', 'target_id', gen_random_uuid())), 5);
  perform pg_temp.check((select status = 'pending' and is_update and target_id is not null from fb_scraped_posts where id = v_id),
    'cambio en vuelo: vuelve a pending como ACTUALIZACIÓN del registro recién guardado');

  -- ejecución abandonada: 'processing' viejo se recupera
  perform claim_fb_scraped_posts('MUERTO', 10, 120);
  update fb_scraped_posts set claimed_at = now() - interval '10 minutes' where claimed_by = 'MUERTO';
  select count(*) into n from claim_fb_scraped_posts('H6', 10, 120);
  perform pg_temp.check(n >= 1, 'se recuperan publicaciones de una ejecución abandonada');
end $$;

-- 4. Puntos de control
do $$
declare v_run uuid;
begin
  select id into v_run from apify_sync_runs limit 1;
  perform advance_fb_group_checkpoints(v_run, '[{"group_key":"g:a","group_url":"https://www.facebook.com/groups/a","group_title":"A","newest_post_at":"2026-11-28T10:05:00Z","newest_post_id":"2"}]');
  perform pg_temp.check((select newest_post_id = '2' and status = 'ok' from fb_group_checkpoints where group_key = 'g:a'), 'checkpoint inicial');
  -- corrida con posts más viejos (fuera de orden) no retrocede
  perform advance_fb_group_checkpoints(v_run, '[{"group_key":"g:a","group_url":null,"group_title":null,"newest_post_at":"2026-11-28T08:00:00Z","newest_post_id":"0"}]');
  perform pg_temp.check((select newest_post_id = '2' and newest_post_at = '2026-11-28T10:05:00Z' and group_url is not null from fb_group_checkpoints where group_key = 'g:a'),
    'posts fuera de orden no retroceden el checkpoint');
  -- fallo: no mueve newest_post_at, suma errores
  perform fail_fb_group_checkpoints(v_run, null, 'Apify TIMED-OUT');
  perform fail_fb_group_checkpoints(v_run, array['g:a'], 'Apify FAILED');
  perform pg_temp.check((select consecutive_errors = 2 and status = 'error' and newest_post_id = '2' from fb_group_checkpoints where group_key = 'g:a'),
    'fallo no avanza checkpoint y cuenta errores consecutivos');
  perform advance_fb_group_checkpoints(v_run, '[{"group_key":"g:a","group_url":null,"group_title":null,"newest_post_at":"2026-11-28T11:00:00Z","newest_post_id":"7"}]');
  perform pg_temp.check((select consecutive_errors = 0 and newest_post_id = '7' from fb_group_checkpoints where group_key = 'g:a'), 'recuperación reinicia errores');
end $$;

-- 5. Lock con expiración
do $$
begin
  delete from apify_sync_locks;
  perform pg_temp.check(acquire_apify_sync_lock('sync', 'A', 60), 'A obtiene el lock');
  perform pg_temp.check(not acquire_apify_sync_lock('sync', 'B', 60), 'B no lo obtiene mientras está vigente');
  perform pg_temp.check(acquire_apify_sync_lock('sync', 'A', 60), 'A puede renovarlo');
  perform pg_temp.check(not release_apify_sync_lock('sync', 'B'), 'B no puede liberar el lock de A');
  update apify_sync_locks set expires_at = now() - interval '1 second';
  perform pg_temp.check(acquire_apify_sync_lock('sync', 'B', 60), 'lock vencido (holder caído) se recupera');
  perform pg_temp.check(release_apify_sync_lock('sync', 'B'), 'B lo libera');
end $$;
