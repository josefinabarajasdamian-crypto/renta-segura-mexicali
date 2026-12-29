#!/usr/bin/env bash
# Recuperación de publicaciones, freno de Gemini y estadísticas, en un Postgres local
# AISLADO (nunca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_recovery_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=recovery_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
P="psql -q -v ON_ERROR_STOP=1 -d $DB"; M=supabase/migrations; NEW=$M/20261230120000_post_recovery.sql
{ $P -f tests/sql/supabase_env.sql; $P -f supabase/schema.sql; $P -f $M/20261128000000_apify_incremental_sync.sql; $P -f tests/sql/vault_env.sql; $P -f $M/20261227120000_apify_accounts.sql; $P -f $M/20261228120000_apify_provisioning.sql; } 2>/dev/null
if $P -f $NEW >/dev/null 2>&1; then echo "FAIL debía exigir la anterior"; exit 1; fi
$P -f $M/20261229120000_extraction_planner.sql 2>/dev/null
q() { $P -Atc "set role service_role; $1"; }
ok() { echo "ok - $1"; }
fail() { echo "FAIL $1"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3 (esperado '$2', obtenido '$1')"; ok "$3"; }
denied() { if q "$2" >/dev/null 2>&1; then fail "$1"; fi; ok "$1"; }

# Datos anteriores a la migración
O=$($P -Atc "insert into apify_accounts (label, is_original, is_active) values ('o', true, true) on conflict do nothing; select id from apify_accounts limit 1")
$P -c "insert into apify_extraction_config (actor_id,input,cron,timezone) values ('a','{\"resultsLimit\":9,\"onlyPostsNewerThan\":\"1 day\"}','0 0 * * *','America/Tijuana')" -c "insert into fb_groups (group_key, url) values ('g:a','https://www.facebook.com/groups/a')"
R=$($P -Atc "insert into apify_sync_runs (apify_run_id, account_id, status, posts_extracted, posts_saved, cost_usd, group_stats) values ('r','$O','succeeded',4,1,0.04,'[{\"group_key\":\"g:a\",\"extracted\":4,\"new\":4}]') returning id")
$P -c "insert into properties (title, zone, location) values ('Casa','Centro','Mexicali')"
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, target_table, target_id, first_seen_run, posted_at) select '1','h1','g:a','{\"text\":\"a\"}','saved','properties', id,'$R', now()-interval '3 hours' from properties"
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, first_seen_run, posted_at) values ('2','h2','g:a','{\"text\":\"b\"}','ignored','$R', now()-interval '2 hours'),('3','h3','g:a','{\"text\":\"c\"}','ignored','$R', now()-interval '1 hour'),('4','h4','g:a','{\"text\":\"d\"}','ignored','$R', now())"
BEFORE=$($P -Atc "select md5(string_agg(s.id||status||raw::text||content_hash, '' order by s.id)) from fb_scraped_posts s")
OLD=$(q "select useful||'/'||extracted||'/'||score_useful from fb_group_performance(30)")
for _ in 1 2; do $P -f $NEW -f $M/20261230130000_pause_gemini_where.sql 2>/dev/null; done; $P -f $M/20261231120000_pilot_metrics.sql 2>/dev/null; ok "migración aplicada dos veces"
# Supabase bloquea por la API los UPDATE y DELETE sin WHERE; aquí no hay esa extensión.
eq "$($P -Atc "select count(*) from pg_proc p, regexp_split_to_table(p.prosrc, ';') st where p.pronamespace = 'public'::regnamespace and st ~* '^\s*(begin\s+)?(update|delete from)\s+public\.' and st !~* '\mwhere\M'")" 0 "ninguna función modifica una tabla sin WHERE"
eq "$($P -Atc "select md5(string_agg(s.id||status||raw::text||content_hash, '' order by s.id)) from fb_scraped_posts s")" "$BEFORE" "la migración no cambia ninguna publicación"
eq "$(q "select useful||'/'||extracted||'/'||score_useful from fb_group_performance(30)")" "$OLD" "ni las estadísticas de lo ya decidido"

id() { $P -Atc "select id from fb_scraped_posts where dedup_key='$1'"; }
st() { $P -Atc "select status||'/'||attempts from fb_scraped_posts where dedup_key='$1'"; }
claim() { q "select count(*) from claim_fb_scraped_posts('w', 10, 180)" >/dev/null; }
done_() { q "select complete_fb_scraped_posts('w', '[{\"id\":\"$(id $1)\",\"claimed_hash\":\"h$1\",$2}]', 5)" >/dev/null; }

# --- Recuperar ---
eq "$(q "select requeue_fb_scraped_posts(array['$(id 1)','$(id 2)']::uuid[])")" 1 "solo vuelve a la cola lo descartado: lo importado no se duplica"
eq "$($P -Atc "select status||'/'||(decision->>'recovered')||'/'||(decision->'previous'->0->>'status') from fb_scraped_posts where dedup_key='2'")" "pending/true/ignored" "conserva la decisión anterior"
eq "$(q "select requeue_fb_scraped_posts(array['$(id 2)']::uuid[])")" 0 "pedirlo dos veces no hace nada"
$P -c "update fb_scraped_posts set status='ignored' where dedup_key='1'"
eq "$(q "select requeue_fb_scraped_posts(array['$(id 1)']::uuid[])")" 0 "un cambio descartado de algo ya importado tampoco"
$P -c "update fb_scraped_posts set status='saved' where dedup_key='1'"

# --- Saturación ---
for _ in 1 2 3 4 5 6 7; do $P -c "update fb_scraped_posts set next_attempt_at=null where dedup_key='2'"; claim; done_ 2 '"result":"saturated","error":"saturado","retry_in_seconds":300'; done
eq "$(st 2)" "pending/0" "siete saturaciones seguidas no gastan intentos ni la pierden"
eq "$($P -Atc "select next_attempt_at > now() + interval '4 minutes' from fb_scraped_posts where dedup_key='2'")" t "y espera antes de volver a intentar"
eq "$(q "select count(*) from claim_fb_scraped_posts('w', 10, 180)")" 0 "mientras espera nadie la toma"
for _ in 1 2 3 4 5; do $P -c "update fb_scraped_posts set next_attempt_at=null where dedup_key='2'"; claim; done_ 2 '"result":"retry","error":"x"'; done
eq "$(st 2)" "error/5" "un fallo propio sí agota los intentos, y queda en la bandeja"

# --- Bandeja ---
q "select requeue_fb_scraped_posts(array['$(id 2)','$(id 3)']::uuid[])" >/dev/null; claim
eq "$(q "select score_extracted < 2.01 from fb_group_performance(30)")" t "lo que aún no se decide no cuenta como fracaso del grupo"
done_ 3 '"result":"needs_manual_review","decision":{"by":"ia","reason":"descarte_dudoso","version":2},"rescued_images":["https://x/1.jpg"]'
eq "$($P -Atc "select (decision->>'reason')||'/'||rescued_images[1]||'/'||jsonb_array_length(decision->'previous') from fb_scraped_posts where dedup_key='3'")" "descarte_dudoso/https://x/1.jpg/1" "guarda motivo, fotos e historial"
eq "$(q "select requeue_fb_scraped_posts(array['$(id 3)']::uuid[], true)")" 1 "el operador puede decir que sí es una renta"
eq "$(q "select (decision->>'forced')||'/'||rescued_images[1] from claim_fb_scraped_posts('w', 10, 180) where dedup_key='3'")" "true/https://x/1.jpg" "la cola recibe esa indicación y las fotos"

# --- Estadísticas ---
PR=$($P -Atc "insert into properties (title, zone, location, needs_review, import_flags) values ('Depa','Sur','Mexicali',true,'{posible_repetida,recuperada}') returning id")
done_ 3 "\"result\":\"saved\",\"target_table\":\"properties\",\"target_id\":\"$PR\",\"decision\":{\"by\":\"operador\",\"reason\":\"oferta\",\"version\":2}"
eq "$(q "select useful from fb_group_performance(30)")" 1 "una posible repetida no cuenta como útil"
$P -c "update properties set needs_review=false where id='$PR'"
eq "$(q "select useful||'/'||(score_useful > 1.9) from fb_group_performance(30)")" "2/true" "al aprobarla suma al grupo y a la fecha en que se pagó"
eq "$(q "select saved||'/'||posts from apify_account_history()")" "2/4" "el historial de la cuenta incluye lo recuperado"
eq "$(q "select requeue_fb_scraped_posts(array['$(id 3)']::uuid[])")" 0 "una recuperada ya importada no vuelve a la cola"

$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, decision) values ('b1','x','g:b','{}','duplicate', jsonb_build_object('reason','repetida','property_id','$PR'))" -c "insert into fb_groups (group_key, url) values ('g:b','https://www.facebook.com/groups/b')"
eq "$(q "select cross_duplicates||'/'||duplicates from fb_group_performance(30) where group_key='g:b'")" "1/1" "una propiedad que ya trajo otro grupo cuenta como repetida entre grupos"
$P -c "delete from fb_scraped_posts where dedup_key='b1'" -c "delete from fb_groups where group_key='g:b'"

# --- Cierre por el operador ---
$P -c "update fb_scraped_posts set status='needs_manual_review', rescued_images='{https://x/2.jpg}', decision='{\"by\":\"ia\"}' where dedup_key='4'"
eq "$(q "select resolve_fb_scraped_post('$(id 4)','ignored')")" "{https://x/2.jpg}" "al descartar devuelve las fotos que hay que borrar"
eq "$($P -Atc "select status||'/'||(decision->>'by')||'/'||(rescued_images is null) from fb_scraped_posts where dedup_key='4'")" "ignored/operador/true" "queda como decisión del operador"
eq "$(q "select resolve_fb_scraped_post('$(id 4)','ignored') is null")" t "resolverla dos veces no hace nada"
denied "solo admite resultados válidos" "select resolve_fb_scraped_post('$(id 4)','saved')"

# --- Purga ---
$P -c "update fb_scraped_posts set status='needs_manual_review', processed_at=now()-interval '100 days' where dedup_key='4'" -c "update fb_scraped_posts set processed_at=now()-interval '100 days' where dedup_key='1'"
eq "$(q "select purge_fb_scraped_posts_raw(90)")" 1 "la purga no borra lo que espera decisión"
$P -c "update fb_scraped_posts set processed_at=now()-interval '181 days' where dedup_key='4'"
eq "$(q "select purge_fb_scraped_posts_raw(90)")" 1 "pero no lo conserva para siempre"

# --- Gemini ---
eq "$(q "select string_agg(take_gemini_request(3)->>'ok', ',') from generate_series(1,4)")" "true,true,true,false" "el tope diario se respeta"
eq "$(q "select (r->>'why')||'/'||((r->>'wait_seconds')::int between 600 and 91000) from take_gemini_request(3) r")" "limite_diario/true" "y espera al reinicio de la cuota"
eq "$(q "select requests from gemini_usage")" 3 "una llamada rechazada no se cuenta"
eq "$(q "select pause_gemini()")/$(q "select pause_gemini()")" "120/240" "cada saturación seguida duplica la espera"
eq "$(q "select take_gemini_request(400)->>'why'")" pausa "en pausa nadie llama, tampoco otra instancia"
for _ in 1 2 3 4 5 6; do q "select pause_gemini()" >/dev/null; done
eq "$(q "select pause_gemini() <= 3600")" t "la espera tiene máximo"
q "select gemini_succeeded()"; eq "$(q "select take_gemini_request(400)->>'ok'")" true "al responder se reanuda"
$P -c "truncate gemini_usage"; for _ in $(seq 1 20); do q "select take_gemini_request(10)" >/dev/null & done; wait
eq "$(q "select requests from gemini_usage")" 10 "20 llamadas a la vez no rebasan un tope de 10"

for r in anon authenticated; do for s in "select * from gemini_usage" "select * from gemini_state" "select take_gemini_request(1)" "select pause_gemini(1)" "select gemini_succeeded()" "select requeue_fb_scraped_posts('{}')" "select resolve_fb_scraped_post(gen_random_uuid(),'ignored')" "select * from claim_fb_scraped_posts('x',1,1)" "select * from fb_group_performance(30)" "select * from apify_account_history()"; do
  if $P -c "set role $r; $s" >/dev/null 2>&1; then fail "$r pudo: $s"; fi; done; ok "$r sin acceso"; done
echo "SQL recuperación: todas las pruebas pasaron"
