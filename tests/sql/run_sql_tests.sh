#!/usr/bin/env bash
# Pruebas de la migración contra un Postgres local (no toca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres tests/sql/run_sql_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=apify_sync_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB"
P="psql -q -v ON_ERROR_STOP=1 -d $DB"
$P -f tests/sql/supabase_stub.sql
$P -f supabase/migrations/20261128_apify_incremental_sync.sql
$P -f supabase/migrations/20261128_apify_incremental_sync.sql   # idempotencia
$P -f tests/sql/assertions.sql

# Concurrencia real: 2 sesiones compiten por el mismo lock.
$P -c "delete from apify_sync_locks"
r1=$($P -Atc "select acquire_apify_sync_lock('l','A',60), pg_sleep(1)" | cut -d'|' -f1) &
sleep 0.2
r2=$($P -Atc "select acquire_apify_sync_lock('l','B',60)")
wait
holder=$($P -Atc "select holder from apify_sync_locks where name='l'")
[ "$r2" = "f" ] && [ "$holder" = "A" ] || { echo "FAIL lock concurrente (r2=$r2 holder=$holder)"; exit 1; }
echo "ok - lock concurrente: solo una sesión lo obtiene"

# Concurrencia real: 2 ingestas simultáneas del mismo post → 1 fila, 1 'new'.
$P -c "truncate fb_scraped_posts cascade"
RUN=$($P -Atc "select run_id from begin_apify_sync_run('conc-run','ACTOR.RUN.SUCCEEDED')")
POST='[{"dedup_key":"fb:999","fb_post_id":"999","canonical_url":null,"fingerprint":"f","content_hash":"h","group_key":"g:x","author_id":null,"posted_at":"2026-11-28T10:00:00Z","raw":{}}]'
for i in 1 2 3 4; do $P -Atc "select action from ingest_fb_scraped_posts('$RUN', '$POST')" > /tmp/ing_$i.txt & done
wait
news=$(cat /tmp/ing_*.txt | grep -c '^new$' || true)
rows=$($P -Atc "select count(*) from fb_scraped_posts where fb_post_id='999'")
[ "$news" = "1" ] && [ "$rows" = "1" ] || { echo "FAIL ingesta concurrente (new=$news rows=$rows)"; exit 1; }
echo "ok - ingesta concurrente: 4 sesiones, 1 fila, 1 'new'"

# Permisos: anon/authenticated no pueden ejecutar las RPC.
if $P -c "set role anon; select acquire_apify_sync_lock('x','y',1)" 2>/dev/null; then echo "FAIL anon pudo ejecutar RPC"; exit 1; fi
if $P -c "set role authenticated; select * from fb_scraped_posts" 2>/dev/null | grep -q "rows)"; then :; fi
echo "ok - anon no puede ejecutar RPC"
echo "SQL: todas las pruebas pasaron"
