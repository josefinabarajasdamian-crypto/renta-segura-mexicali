-- Aserciones RS-002: checkpoint efectivo, recuperación, vínculo de
-- solicitudes, idempotencia anuncio↔cola y retención.
\set ON_ERROR_STOP 1

create or replace function pg_temp.check(cond boolean, msg text) returns void language plpgsql as $$
begin
  if not coalesce(cond, false) then raise exception 'FAIL: %', msg; end if;
  raise notice 'ok - %', msg;
end $$;

create or replace function pg_temp.adv(run uuid, key text, cfrom timestamptz, cto timestamptz, trunc boolean, rec boolean)
returns void language sql as $$
  select public.advance_fb_group_checkpoints(run, jsonb_build_array(jsonb_build_object(
    'group_key', key, 'group_url', 'https://www.facebook.com/groups/' || key, 'group_title', key,
    'newest_post_at', cto, 'newest_post_id', 'x', 'covered_from', cfrom, 'covered_to', cto,
    'truncated', trunc, 'is_recovery', rec)));
$$;

-- 1. Checkpoint efectivo y recuperación
do $$
declare v_run uuid; t0 timestamptz := '2026-11-28T10:00:00Z';
begin
  select run_id into v_run from begin_apify_sync_run('rs002-1', null);

  perform pg_temp.adv(v_run, 'g1', t0 - interval '30 min', t0, false, false);
  perform pg_temp.check((select covered_until = t0 and not needs_recovery from fb_group_checkpoints where group_key = 'g1'),
    'primera corrida completa fija el checkpoint efectivo');

  perform pg_temp.adv(v_run, 'g1', t0 + interval '15 min' - interval '30 min', t0 + interval '15 min', false, false);
  perform pg_temp.check((select covered_until = t0 + interval '15 min' from fb_group_checkpoints where group_key = 'g1'),
    'corrida con ventana solapada avanza el checkpoint');

  -- Hueco: la siguiente corrida exitosa llega 3 h después (ventana 30 min).
  perform pg_temp.adv(v_run, 'g1', t0 + interval '3 hours' - interval '30 min', t0 + interval '3 hours', false, false);
  perform pg_temp.check((select covered_until = t0 + interval '15 min' and needs_recovery
                                and recovery_from = t0 + interval '15 min' from fb_group_checkpoints where group_key = 'g1'),
    'hueco detectado: NO avanza y marca recuperación desde el checkpoint');

  -- Otra corrida normal mientras sigue el hueco: conserva el inicio del hueco.
  perform pg_temp.adv(v_run, 'g1', t0 + interval '195 min' - interval '30 min', t0 + interval '195 min', false, false);
  perform pg_temp.check((select needs_recovery and recovery_from = t0 + interval '15 min' and covered_until = t0 + interval '15 min'
                           from fb_group_checkpoints where group_key = 'g1'),
    'el hueco no se "olvida" con corridas normales posteriores');

  -- Corrida de recuperación desde el checkpoint (con margen): cierra el hueco.
  perform pg_temp.adv(v_run, 'g1', t0 + interval '5 min', t0 + interval '200 min', false, true);
  perform pg_temp.check((select covered_until = t0 + interval '200 min' and not needs_recovery and recovery_from is null
                           from fb_group_checkpoints where group_key = 'g1'),
    'recuperación completa cierra el hueco y avanza');

  -- Tope de resultsLimit: no avanza aunque la ventana se solape.
  perform pg_temp.adv(v_run, 'g1', t0 + interval '190 min', t0 + interval '215 min', true, false);
  perform pg_temp.check((select covered_until = t0 + interval '200 min' and needs_recovery and recovery_from = t0 + interval '200 min'
                           from fb_group_checkpoints where group_key = 'g1'),
    'corrida truncada por resultsLimit NO avanza el checkpoint');

  -- Recuperación también truncada: cuenta intento.
  perform pg_temp.adv(v_run, 'g1', t0 + interval '195 min', t0 + interval '220 min', true, true);
  perform pg_temp.check((select recovery_attempts = 1 and needs_recovery from fb_group_checkpoints where group_key = 'g1'),
    'recuperación truncada suma intento (para el tope de costo)');
  perform block_fb_group_recovery('g1');
  perform pg_temp.check((select recovery_blocked from fb_group_checkpoints where group_key = 'g1'), 'grupo bloqueado para recuperación automática');

  perform pg_temp.adv(v_run, 'g1', t0 + interval '195 min', t0 + interval '230 min', false, true);
  perform pg_temp.check((select not needs_recovery and not recovery_blocked and recovery_attempts = 0
                                and covered_until = t0 + interval '230 min' from fb_group_checkpoints where group_key = 'g1'),
    'recuperación completa (p. ej. manual con más límite) desbloquea y reinicia');

  -- Grupo nuevo cuya PRIMERA corrida ya viene truncada.
  perform pg_temp.adv(v_run, 'g2', t0 - interval '30 min', t0, true, false);
  perform pg_temp.check((select covered_until is null and needs_recovery and recovery_from = t0 - interval '30 min'
                           from fb_group_checkpoints where group_key = 'g2'),
    'primera corrida truncada: sin checkpoint y hueco desde el inicio de su ventana');
  perform pg_temp.adv(v_run, 'g2', t0 - interval '20 min', t0 + interval '15 min', false, false);
  perform pg_temp.check((select needs_recovery and covered_until is null from fb_group_checkpoints where group_key = 'g2'),
    'una corrida que no cubre el inicio del hueco no lo cierra');
  perform pg_temp.adv(v_run, 'g2', t0 - interval '35 min', t0 + interval '20 min', false, true);
  perform pg_temp.check((select not needs_recovery and covered_until = t0 + interval '20 min' from fb_group_checkpoints where group_key = 'g2'),
    'recuperación que cubre el inicio del hueco lo cierra');

  -- Ventana sin límite (sin onlyPostsNewerThan) y sin tope: cubre todo.
  perform pg_temp.adv(v_run, 'g1', null, t0 + interval '6 hours', false, false);
  perform pg_temp.check((select covered_until = t0 + interval '6 hours' from fb_group_checkpoints where group_key = 'g1'),
    'ventana sin límite y sin tope cubre todo');
end $$;

-- 2. Vínculo corrida ↔ solicitud
do $$
declare v_manual uuid; v_rec uuid; r record;
begin
  insert into import_requests (kind, status, requested_input, created_at)
  values ('manual', 'launching', '{"onlyPostsNewerThan":"2026-11-20"}', now()) returning id into v_manual;
  insert into import_requests (kind, status, group_key, requested_input, created_at)
  values ('recovery', 'launching', 'g:a', '{"onlyPostsNewerThan":"2026-11-28T09:50:00","startUrls":[{"url":"https://www.facebook.com/groups/a"}]}', now())
  returning id into v_rec;

  select * into r from resolve_import_request('sched-1', now() + interval '10 seconds', '30 minutes', array['https://www.facebook.com/groups/a']);
  perform pg_temp.check(r.id is null, 'corrida programada no se confunde con solicitudes pendientes');

  select * into r from resolve_import_request('rec-1', now() + interval '10 seconds', '2026-11-28T09:50:00', array['https://www.facebook.com/groups/b']);
  perform pg_temp.check(r.id is null, 'recuperación de otro grupo no se reclama');

  select * into r from resolve_import_request('rec-1', now() + interval '10 seconds', '2026-11-28T09:50:00', array['https://www.facebook.com/groups/a']);
  perform pg_temp.check(r.id = v_rec and r.kind = 'recovery' and r.group_key = 'g:a', 'recuperación se vincula por input exacto');

  select * into r from resolve_import_request('man-1', now() + interval '10 minutes', '2026-11-20', '{}');
  perform pg_temp.check(r.id is null, 'fuera de la ventana de tiempo no se reclama');

  update import_requests set apify_run_id = 'man-1', status = 'linked' where id = v_manual;
  select * into r from resolve_import_request('man-1', now(), 'cualquiera', '{}');
  perform pg_temp.check(r.id = v_manual and r.kind = 'manual', 'vínculo directo por apify_run_id');
end $$;

-- 3. Idempotencia anuncio ↔ cola (source_post_key)
do $$
declare ok boolean := false;
begin
  insert into public.properties (title, description, source_post_key) values ('a', 'texto rs002 a', 'fb:777');
  begin
    insert into public.properties (title, description, source_post_key) values ('b', 'texto rs002 b', 'fb:777');
  exception when unique_violation then ok := true;
  end;
  perform pg_temp.check(ok, 'source_post_key impide guardar dos veces el mismo post');
end $$;

-- 4. Retención de datos crudos
do $$
declare v_run uuid; n int; failed boolean := false;
begin
  select run_id into v_run from begin_apify_sync_run('rs002-purge', null);
  perform ingest_fb_scraped_posts(v_run, '[
    {"dedup_key":"fb:5001","fb_post_id":"5001","canonical_url":"https://www.facebook.com/groups/a/posts/5001","fingerprint":"fp5001","content_hash":"c5001","group_key":"g:a","author_id":"u1","posted_at":"2026-08-01T10:00:00Z","raw":{"text":"Juan 6861234567"}},
    {"dedup_key":"fb:5002","fb_post_id":"5002","canonical_url":null,"fingerprint":null,"content_hash":"c5002","group_key":"g:a","author_id":"u2","posted_at":"2026-11-28T10:00:00Z","raw":{"text":"reciente"}}
  ]');
  update fb_scraped_posts set status = 'saved', processed_at = now() - interval '120 days' where fb_post_id = '5001';
  update fb_scraped_posts set status = 'saved', processed_at = now() where fb_post_id = '5002';
  begin
    perform purge_fb_scraped_posts_raw(1);
  exception when others then failed := true;
  end;
  perform pg_temp.check(failed, 'retención mínima de 7 días forzada');
  select purge_fb_scraped_posts_raw(90) into n;
  perform pg_temp.check(n = 1, 'solo se purga lo resuelto y antiguo');
  perform pg_temp.check((select raw = '{}'::jsonb and author_id is null and raw_purged_at is not null
                                and dedup_key = 'fb:5001' and fingerprint = 'fp5001' and content_hash = 'c5001'
                                and canonical_url is not null from fb_scraped_posts where fb_post_id = '5001'),
    'purga borra datos personales y conserva identificadores de deduplicación');
  perform pg_temp.check((select raw->>'text' = 'reciente' from fb_scraped_posts where fb_post_id = '5002'), 'lo reciente se conserva');
  perform pg_temp.check((select action = 'unchanged' from ingest_fb_scraped_posts(v_run,
      '[{"dedup_key":"fb:5001","fb_post_id":"5001","canonical_url":null,"fingerprint":"fp5001","content_hash":"c5001","group_key":"g:a","author_id":"u1","posted_at":"2026-08-01T10:00:00Z","raw":{"text":"Juan 6861234567"}}]')),
    'tras la purga el post sigue deduplicándose (no vuelve a Gemini)');
end $$;
