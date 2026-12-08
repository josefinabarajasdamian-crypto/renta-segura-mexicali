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

# --- Conservación de registros existentes (RS-003.2) ---
# Datos "de producción" sembrados ANTES de la migración; su huella debe ser
# idéntica después (la migración solo agrega columnas/tablas).
$P -q -c "insert into properties (title, price, description, needs_review) values ('Casa legacy 1', 5000, 'legacy-desc-1', false), ('Casa legacy 2', 6500, 'legacy-desc-2', true)" \
   -c "insert into demands (message, name, budget) values ('legacy demanda 1', 'Ana', '5000'), ('legacy demanda 2', 'Luis', '6000')" \
   -c "insert into import_requests (from_date, to_date) values ('2026-10-01', '2026-10-31')" >/dev/null
fp() { $P -Atc "select md5(coalesce((select string_agg(id::text||title||price::text||coalesce(description,'')||needs_review::text, ',' order by id) from properties),'')
  || coalesce((select string_agg(id::text||message||name||coalesce(budget,''), ',' order by id) from demands),'')
  || coalesce((select string_agg(id::text||coalesce(from_date::text,'')||coalesce(to_date::text,''), ',' order by id) from import_requests),''))"; }
FP_BEFORE=$(fp)
ROWS_BEFORE=$($P -Atc "select (select count(*) from properties)||'/'||(select count(*) from demands)||'/'||(select count(*) from import_requests)")

# Antes de la migración el estado del esquema NO existe (el panel debe poder detectarlo).
[ "$($P -Atc "select to_regclass('public.apify_sync_runs') is null")" = "t" ] || { echo "FAIL apify_sync_runs ya existía antes de la migración"; exit 1; }
echo "ok - antes de migrar: apify_sync_runs no existe (to_regclass es NULL, como en el entorno con el error)"

$P -f $MIG >/dev/null 2>&1 || $P -f $MIG
FP_AFTER=$(fp)
ROWS_AFTER=$($P -Atc "select (select count(*) from properties)||'/'||(select count(*) from demands)||'/'||(select count(*) from import_requests)")
[ "$FP_BEFORE" = "$FP_AFTER" ] && [ "$ROWS_BEFORE" = "$ROWS_AFTER" ] || { echo "FAIL la migración alteró registros existentes ($ROWS_BEFORE -> $ROWS_AFTER)"; exit 1; }
echo "ok - migración conserva registros existentes ($ROWS_AFTER properties/demands/import_requests, huella idéntica)"
# Filas antiguas reciben los defaults de las columnas nuevas.
[ "$($P -Atc "select count(*) from import_requests where kind='manual' and status='linked' and apify_run_id is null")" = "1" ] \
  || { echo "FAIL defaults de import_requests"; exit 1; }
echo "ok - solicitudes antiguas de import_requests quedan como manual/linked"
$P -f $MIG >/dev/null 2>&1 || { echo "FAIL migración no idempotente"; $P -f $MIG; exit 1; }
echo "ok - migración aplicada dos veces (idempotente)"

# --- apify_sync_schema_status(): verde con la migración, rojo si falta algo ---
status_problems() { $P -Atc "set role service_role; select
  (select count(*) from jsonb_each(s->'tables') e where not (e.value->>'exists')::boolean or not (e.value->>'rls')::boolean)
 + (select count(*) from jsonb_each(s->'functions') e where not (e.value->>'exists')::boolean or not (e.value->>'service_role')::boolean or (e.value->>'client_roles')::boolean)
 + (select count(*) from jsonb_each(s->'indexes') e where not e.value::text::boolean)
 from (select public.apify_sync_schema_status() as s) x"; }
[ "$(status_problems | tail -1)" = "0" ] || { echo "FAIL apify_sync_schema_status reporta problemas con la migración completa"; exit 1; }
[ "$($P -Atc "select jsonb_object_keys(public.apify_sync_schema_status()->'tables')" | wc -l)" = "4" ] || { echo "FAIL tablas del status"; exit 1; }
echo "ok - apify_sync_schema_status(): 4 tablas con RLS, 12 funciones (solo service_role) e índices presentes"
for role in anon authenticated; do
  if $P -c "set role $role; select public.apify_sync_schema_status()" >/dev/null 2>&1; then echo "FAIL $role pudo ejecutar apify_sync_schema_status"; exit 1; fi
done
echo "ok - apify_sync_schema_status(): anon/authenticated denegados"
# Falso verde imposible: si falta un índice, una función o la RLS, el status lo delata.
$P -c "drop index public.fb_scraped_posts_group_idx" >/dev/null
[ "$(status_problems | tail -1)" = "1" ] || { echo "FAIL el status no detectó el índice ausente"; exit 1; }
$P -c "alter table public.apify_sync_locks disable row level security" >/dev/null
[ "$(status_problems | tail -1)" = "2" ] || { echo "FAIL el status no detectó RLS desactivada"; exit 1; }
$P -c "grant execute on function public.purge_fb_scraped_posts_raw(integer) to anon" >/dev/null
[ "$(status_problems | tail -1)" = "3" ] || { echo "FAIL el status no detectó permiso indebido a anon"; exit 1; }
$P -c "drop function public.claim_fb_scraped_posts(text, integer, integer)" >/dev/null
[ "$(status_problems | tail -1)" = "4" ] || { echo "FAIL el status no detectó la función ausente"; exit 1; }
echo "ok - apify_sync_schema_status() detecta índice ausente, RLS desactivada, permiso indebido y función ausente"
$P -f $MIG >/dev/null 2>&1 || { echo "FAIL re-aplicar la migración no reparó el esquema"; $P -f $MIG; exit 1; }
[ "$(status_problems | tail -1)" = "0" ] || { echo "FAIL el esquema no quedó reparado"; exit 1; }
echo "ok - re-aplicar la migración (idempotente) repara el esquema y el status vuelve a 0 problemas"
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

# --- Estrés de concurrencia de resolve_import_request (RS-003.1) ---
# STRESS_ITERATIONS (default 100) repeticiones de cada escenario. Cada sesión
# corre con lock_timeout para que una espera indefinida falle en vez de
# colgar la suite, y cualquier "deadlock" en stderr es un fallo.
ITER=${STRESS_ITERATIONS:-100}
STRESS_DIR=$(mktemp -d)
resolve_call() { # $1 run id, $2 archivo de salida
  PGOPTIONS='-c lock_timeout=5000' psql -q -v ON_ERROR_STOP=1 -d $DB -Atc "select id from resolve_import_request('$1', now() + interval '5 seconds', '2026-11-27', '{}')" > "$2" 2> "$2.err"
}
stress_fail() { echo "FAIL $1"; cat "$STRESS_DIR"/*.err 2>/dev/null | head -5; exit 1; }
new_request() { $P -Atc "insert into import_requests (kind, status, requested_input) values ('manual','launching','{\"onlyPostsNewerThan\":\"2026-11-27\"}')" >/dev/null; }
reset_requests() { $P -c "delete from import_requests where status = 'launching' or apify_run_id like 'stress-%'" >/dev/null; rm -f "$STRESS_DIR"/*; }

# A) Mismo apify_run_id, 2 entregas simultáneas, 1 solicitud: ambas ven la MISMA.
for i in $(seq 1 "$ITER"); do
  reset_requests; new_request
  resolve_call "stress-a-$i" "$STRESS_DIR/a1" & resolve_call "stress-a-$i" "$STRESS_DIR/a2" & wait
  linked=$($P -Atc "select count(*) from import_requests where apify_run_id='stress-a-$i' and status='linked'")
  [ "$linked" = "1" ] && [ -s "$STRESS_DIR/a1" ] && [ "$(cat "$STRESS_DIR/a1")" = "$(cat "$STRESS_DIR/a2")" ] \
    || stress_fail "estrés A, iteración $i (linked=$linked r1=$(cat "$STRESS_DIR/a1") r2=$(cat "$STRESS_DIR/a2"))"
done
echo "ok - estrés A: $ITER iteraciones, mismo run id simultáneo, siempre la misma solicitud"

# B) Run ids DISTINTOS, 1 solicitud: exactamente una corrida la reclama.
for i in $(seq 1 "$ITER"); do
  reset_requests; new_request
  resolve_call "stress-b-$i-x" "$STRESS_DIR/b1" & resolve_call "stress-b-$i-y" "$STRESS_DIR/b2" & wait
  linked=$($P -Atc "select count(*) from import_requests where apify_run_id like 'stress-b-$i-%' and status='linked'")
  got=$(( $( [ -s "$STRESS_DIR/b1" ] && echo 1 || echo 0 ) + $( [ -s "$STRESS_DIR/b2" ] && echo 1 || echo 0 ) ))
  [ "$linked" = "1" ] && [ "$got" = "1" ] || stress_fail "estrés B, iteración $i (linked=$linked recibieron=$got)"
done
echo "ok - estrés B: $ITER iteraciones, run ids distintos y 1 solicitud, solo una corrida la reclama"

# C) Run ids distintos, 2 solicitudes: cada corrida reclama una distinta.
for i in $(seq 1 "$ITER"); do
  reset_requests; new_request; new_request
  resolve_call "stress-c-$i-x" "$STRESS_DIR/c1" & resolve_call "stress-c-$i-y" "$STRESS_DIR/c2" & wait
  linked=$($P -Atc "select count(*) from import_requests where apify_run_id like 'stress-c-$i-%' and status='linked'")
  [ -s "$STRESS_DIR/c1" ] && [ -s "$STRESS_DIR/c2" ] && [ "$(cat "$STRESS_DIR/c1")" != "$(cat "$STRESS_DIR/c2")" ] && [ "$linked" = "2" ] \
    || stress_fail "estrés C, iteración $i (linked=$linked)"
done
echo "ok - estrés C: $ITER iteraciones, run ids distintos y 2 solicitudes, cada una reclama una distinta"

# Sin deadlocks, sin esperas por lock y sin locks consultivos colgados.
grep -il "deadlock\|lock timeout" "$STRESS_DIR"/*.err 2>/dev/null && stress_fail "deadlock o lock timeout detectado"
held=$($P -Atc "select count(*) from pg_locks where locktype='advisory' and pid <> pg_backend_pid()")
[ "$held" = "0" ] || stress_fail "locks consultivos colgados ($held)"
reset_requests; rm -rf "$STRESS_DIR"
echo "ok - estrés: sin deadlocks, sin lock timeout, sin locks consultivos colgados"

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
$P -f supabase/manual/verify_backup_apify_sync.sql 2>&1 | grep -q "Respaldo $SUF verificado" || { echo "FAIL verificación del respaldo"; $P -f supabase/manual/verify_backup_apify_sync.sql; exit 1; }
echo "ok - verify_backup_apify_sync.sql confirma conteo y huella del respaldo"
$P -c "insert into demands (message, name) values ('posterior al respaldo', 'x')" >/dev/null
if $P -f supabase/manual/verify_backup_apify_sync.sql >/dev/null 2>&1; then echo "FAIL la verificación no detectó que el respaldo difiere del vivo"; exit 1; fi
$P -c "delete from demands where message = 'posterior al respaldo'" >/dev/null
echo "ok - verify_backup_apify_sync.sql detecta un respaldo desactualizado"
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
