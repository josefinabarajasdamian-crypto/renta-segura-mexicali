#!/usr/bin/env bash
# Pruebas de base de datos en un Postgres local AISLADO (nunca Supabase real):
#   1. entorno compatible con Supabase (tests/sql/supabase_env.sql)
#   2. supabase/schema.sql completo (esquema actual de producción)
#   3. la migración nueva, dos veces (idempotencia)
#   4. aserciones + pruebas de concurrencia con sesiones paralelas reales
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_sql_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=apify_sync_test
MIG=supabase/migrations/20261128000000_apify_incremental_sync.sql
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB"
P="psql -q -v ON_ERROR_STOP=1 -d $DB"
$P -f tests/sql/supabase_env.sql
$P -f supabase/schema.sql 2>&1 | grep -v "NOTICE" || true
$P -c "select 1 from public.properties limit 0" >/dev/null
echo "ok - schema.sql actual aplicado"
$P -f $MIG >/dev/null 2>&1 || $P -f $MIG
$P -f $MIG >/dev/null 2>&1 || { echo "FAIL migración no idempotente"; $P -f $MIG; exit 1; }
echo "ok - migración aplicada dos veces (idempotente)"
$P -f tests/sql/assertions.sql 2>&1 | sed -n 's/.*NOTICE:  //p'
$P -f tests/sql/assertions_rs002.sql 2>&1 | sed -n 's/.*NOTICE:  //p'

# --- Concurrencia real entre sesiones ---
$P -c "delete from apify_sync_locks"
( $P -Atc "select acquire_apify_sync_lock('l','A',60), pg_sleep(1)" >/dev/null ) &
sleep 0.2
r2=$($P -Atc "select acquire_apify_sync_lock('l','B',60)")
wait
holder=$($P -Atc "select holder from apify_sync_locks where name='l'")
[ "$r2" = "f" ] && [ "$holder" = "A" ] || { echo "FAIL lock concurrente (r2=$r2 holder=$holder)"; exit 1; }
echo "ok - lock concurrente: solo una sesión lo obtiene"

$P -c "truncate fb_scraped_posts cascade"
RUN=$($P -Atc "select run_id from begin_apify_sync_run('conc-run','ACTOR.RUN.SUCCEEDED')")
POST='[{"dedup_key":"fb:999","fb_post_id":"999","canonical_url":null,"fingerprint":"f","content_hash":"h","group_key":"g:x","author_id":null,"posted_at":"2026-11-28T10:00:00Z","raw":{}}]'
for i in 1 2 3 4; do $P -Atc "select action from ingest_fb_scraped_posts('$RUN', '$POST')" > /tmp/ing_$i.txt & done
wait
news=$(cat /tmp/ing_*.txt | grep -c '^new$' || true)
rows=$($P -Atc "select count(*) from fb_scraped_posts where fb_post_id='999'")
[ "$news" = "1" ] && [ "$rows" = "1" ] || { echo "FAIL ingesta concurrente (new=$news rows=$rows)"; exit 1; }
echo "ok - ingesta concurrente: 4 sesiones, 1 fila, 1 'new'"

# Modificaciones concurrentes de la MISMA publicación (v2 y v3 a la vez).
for v in 2 3; do
  PV="[{\"dedup_key\":\"fb:999\",\"fb_post_id\":\"999\",\"canonical_url\":null,\"fingerprint\":\"f\",\"content_hash\":\"h$v\",\"group_key\":\"g:x\",\"author_id\":null,\"posted_at\":\"2026-11-28T10:00:00Z\",\"raw\":{\"v\":$v}}]"
  $P -Atc "select action from ingest_fb_scraped_posts('$RUN', '$PV')" > /tmp/mod_$v.txt &
done
wait
final=$($P -Atc "select content_hash || ':' || (raw->>'v') || ':' || status from fb_scraped_posts where fb_post_id='999'")
rows=$($P -Atc "select count(*) from fb_scraped_posts where fb_post_id='999'")
case "$final" in h2:2:pending|h3:3:pending) ;; *) echo "FAIL modificación concurrente ($final)"; exit 1;; esac
[ "$rows" = "1" ] || { echo "FAIL modificación concurrente duplicó filas"; exit 1; }
echo "ok - 2 modificaciones simultáneas: 1 fila, hash y contenido consistentes ($final)"

# Carrera manual: el webhook reclama la solicitud antes que la ruta que la lanzó.
$P -Atc "insert into import_requests (kind, status, requested_input) values ('manual','launching','{\"onlyPostsNewerThan\":\"2026-11-27\"}')" >/dev/null
( $P -Atc "select id from resolve_import_request('race-run', now() + interval '5 seconds', '2026-11-27', '{}')" > /tmp/res1.txt ) &
( $P -Atc "select id from resolve_import_request('race-run', now() + interval '5 seconds', '2026-11-27', '{}')" > /tmp/res2.txt ) &
wait
linked=$($P -Atc "select count(*) from import_requests where apify_run_id='race-run' and status='linked'")
[ "$linked" = "1" ] && [ -s /tmp/res1.txt ] && [ -s /tmp/res2.txt ] && [ "$(cat /tmp/res1.txt)" = "$(cat /tmp/res2.txt)" ] \
  || { echo "FAIL carrera import_requests (linked=$linked)"; exit 1; }
echo "ok - carrera manual: 2 webhooks simultáneos reclaman la MISMA solicitud una sola vez"

# Permisos con los privilegios por defecto de Supabase.
for fn in "acquire_apify_sync_lock('x','y',1)" "purge_fb_scraped_posts_raw(30)" "ingest_fb_scraped_posts(null,'[]')"; do
  if $P -c "set role anon; select $fn" >/dev/null 2>&1; then echo "FAIL anon pudo ejecutar $fn"; exit 1; fi
  if $P -c "set role authenticated; select $fn" >/dev/null 2>&1; then echo "FAIL authenticated pudo ejecutar $fn"; exit 1; fi
done
$P -c "set role service_role; select acquire_apify_sync_lock('perm','svc',1)" >/dev/null
echo "ok - RPC: anon/authenticated denegados, service_role permitido"

# RLS: el operador lee historial/checkpoints; otros usuarios y anon no; nadie (salvo service_role) lee la cola.
ADMIN=$($P -Atc "select (public.admin_emails())[1]")
cnt() { $P -Atc "set role $1; set request.jwt.claims = '$2'; select count(*) from $3" 2>/dev/null || echo "denied"; }
a=$(cnt authenticated "{\"email\":\"$ADMIN\"}" apify_sync_runs)
u=$(cnt authenticated '{"email":"otro@example.com"}' apify_sync_runs)
n=$(cnt anon '{}' apify_sync_runs)
q=$(cnt authenticated "{\"email\":\"$ADMIN\"}" fb_scraped_posts)
[ "$a" -gt 0 ] && [ "$u" = "0" ] && { [ "$n" = "0" ] || [ "$n" = "denied" ]; } && [ "$q" = "0" ] \
  || { echo "FAIL RLS (admin=$a otro=$u anon=$n cola_admin=$q)"; exit 1; }
echo "ok - RLS: admin ve historial ($a), otro usuario 0, anon 0, cola con datos personales 0 incluso para admin"
# Respaldo / restauración no destructivos y reversión destructiva (aislada).
$P -f supabase/manual/backup_apify_sync.sql >/dev/null 2>&1
SUF=$($P -Atc "select substring(table_name from 'fb_scraped_posts_(.*)') from information_schema.tables where table_schema='apify_backup' and table_name like 'fb_scraped_posts_%' order by 1 desc limit 1")
[ -n "$SUF" ] || { echo "FAIL respaldo no creado"; exit 1; }
before=$($P -Atc "select count(*) from fb_scraped_posts")
$P -c "delete from fb_scraped_posts where id = (select id from fb_scraped_posts order by first_seen_at limit 1)" >/dev/null
sed "s/CAMBIAR_SUFIJO'/$SUF'/; s/if v_suffix = '$SUF'/if v_suffix = 'CAMBIAR_SUFIJO'/" supabase/manual/restore_apify_sync.sql > /tmp/restore.sql
$P -f /tmp/restore.sql >/dev/null 2>&1
after=$($P -Atc "select count(*) from fb_scraped_posts")
[ "$before" = "$after" ] || { echo "FAIL restauración ($before vs $after)"; exit 1; }
echo "ok - respaldo + restauración no destructiva recuperan la fila borrada ($after filas)"
$P -f supabase/manual/rollback_apify_incremental_sync_DESTRUCTIVE.sql >/dev/null 2>&1
gone=$($P -Atc "select to_regclass('public.fb_scraped_posts') is null and to_regclass('apify_backup.fb_scraped_posts_$SUF') is not null")
props=$($P -Atc "select count(*) from public.properties")
[ "$gone" = "t" ] && [ "$props" -gt 0 ] || { echo "FAIL rollback destructivo"; exit 1; }
$P -f $MIG >/dev/null 2>&1 || { echo "FAIL re-aplicar migración tras rollback"; exit 1; }
echo "ok - rollback destructivo conserva properties y el respaldo; la migración se re-aplica limpia"
echo "SQL: todas las pruebas pasaron"
