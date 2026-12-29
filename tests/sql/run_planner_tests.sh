#!/usr/bin/env bash
# Planificador, en un Postgres local AISLADO (nunca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_planner_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=planner_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
P="psql -q -v ON_ERROR_STOP=1 -d $DB"; M=supabase/migrations
{ $P -f tests/sql/supabase_env.sql; $P -f supabase/schema.sql; $P -f $M/20261128000000_apify_incremental_sync.sql; $P -f tests/sql/vault_env.sql; $P -f $M/20261227120000_apify_accounts.sql; } 2>/dev/null
if $P -f $M/20261229120000_extraction_planner.sql >/dev/null 2>&1; then echo "FAIL debía exigir la anterior"; exit 1; fi
$P -f $M/20261228120000_apify_provisioning.sql 2>/dev/null
q() { $P -Atc "set role service_role; $1"; }
ok() { echo "ok - $1"; }
fail() { echo "FAIL $1"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3 (esperado '$2', obtenido '$1')"; ok "$3"; }
denied() { if q "$2" >/dev/null 2>&1; then fail "$1"; fi; ok "$1"; }
$P -c "insert into apify_extraction_config (actor_id,input,cron,timezone) values ('a','{\"resultsLimit\":9,\"onlyPostsNewerThan\":\"1 day\"}','0 0 * * *','UTC')"
for _ in 1 2; do $P -f $M/20261229120000_extraction_planner.sql 2>/dev/null; done; ok "migración aplicada dos veces"
eq "$(q "select timezone from apify_extraction_config")" America/Tijuana "el plan usa la hora local, no la del horario heredado"
$P -c "delete from apify_extraction_config"
O=$(q "select id from apify_accounts")
q "select init_apify_extraction('{\"actor_id\":\"a\",\"input\":{\"resultsLimit\":9,\"onlyPostsNewerThan\":\"1500 minutes\"},\"cron\":\"0 0 * * *\",\"timezone\":\"America/Tijuana\",\"default_budget_usd\":4}','[{\"group_key\":\"g:a\",\"url\":\"https://www.facebook.com/groups/a\"},{\"group_key\":\"g:b\",\"url\":\"https://www.facebook.com/groups/b\"}]')" >/dev/null

V=$(q "select version from apify_extraction_config")
q "update apify_extraction_config set run_hour=9; update apify_extraction_config set run_hour=9, planner_enabled=false, updated_by='x'"; eq "$(q "select version from apify_extraction_config")" "$V" "cambiar la hora no obliga a sincronizar la Task"
q "update fb_groups set priority=3 where group_key='g:b'"; eq "$(q "select version > $V from apify_extraction_config")" t "cambiar un grupo sí"
V=$(q "select version from apify_extraction_config")
q "update apify_extraction_config set input=input"; eq "$(q "select version - $V from apify_extraction_config")" 1 "cambiar la configuración también, una vez"
denied "prioridad fuera de rango" "update fb_groups set priority=9"

# --- Rendimiento ---
R=$($P -Atc "insert into apify_sync_runs (apify_run_id, account_id, status, posts_extracted, cost_usd, group_stats) values ('r','$O','succeeded',12,0.084,'[{\"group_key\":\"g:a\",\"extracted\":8,\"new\":6},{\"group_key\":\"g:b\",\"extracted\":4,\"new\":4}]') returning id")
PR=$($P -Atc "insert into properties (title, zone, location) values ('Casa','Centro','Mexicali'),('Depa',' centro ','Mexicali') returning id" | paste -sd' ')
set -- $PR
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, target_table, target_id, posted_at, first_seen_run, first_seen_at) values
 ('1','h','g:a','{}','saved','properties','$1', now()-interval '6 hours','$R', now()-interval '4 hours'),('2','h','g:a','{}','saved','properties','$2', now()-interval '5 hours','$R', now()-interval '4 hours'),
 ('3','h','g:a','{}','ignored',null,null, now()-interval '4 hours','$R', now()-interval '4 hours'),('4','h','g:a','{}','saved','properties',gen_random_uuid(), now()-interval '8 hours','$R', now()-interval '4 hours'),
 ('5','h','g:a','{}','saved','demands',gen_random_uuid(), now()-interval '7 hours','$R', now()-interval '4 hours'),('6','h','g:a','{}','ignored',null,null, now()-interval '9 hours','$R', now()-interval '4 hours')"
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, duplicate_of) select '7','h','g:b','{}','duplicate', id from fb_scraped_posts where dedup_key='1'"
eq "$(q "select extracted||'/'||unique_posts||'/'||repeated||'/'||useful||'/'||demands||'/'||zones||'/'||round(cost_usd,3)||'/'||posts_per_day||'/'||freshness_hours from fb_group_performance(30) where group_key='g:a'")" "8/6/2/2/1/1/0.056/24.0/1.5" "por grupo: pagadas, únicas, repetidas, útiles vigentes, zonas, costo, ritmo y actualidad"
eq "$(q "select duplicates||'/'||cross_duplicates||'/'||useful from fb_group_performance(30) where group_key='g:b'")" "1/1/0" "detecta repetidos de otro grupo"

$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, target_table, target_id) values ('9','h','g:b','{}','updated','properties','$1')"
eq "$(q "select sum(useful) from fb_group_performance(30)")" 2 "una propiedad cuenta una vez, para quien la trajo primero"
$P -c "update fb_scraped_posts set first_seen_at = first_seen_at - interval '28 days' where dedup_key='1'"
eq "$(q "select useful||'/'||(score_useful between 1.2 and 1.3) from fb_group_performance(90) where group_key='g:a'")" "2/true" "lo de hace 28 días pesa la cuarta parte"

# --- Reloj ---
why() { q "select coalesce(extraction_tick_reason(),'nada')"; }
eq "$(why)" nada "apagado: no hace nada"
q "update apify_extraction_config set planner_enabled=true, app_url='https://renta.test', run_hour=0"
eq "$(why)" plan "encendido y sin plan de hoy: toca planificar"
q "insert into extraction_plans (plan_date, status) values ((now() at time zone 'America/Tijuana')::date, 'running')"
eq "$(why)" plan "plan a medias: se retoma"
denied "solo un plan por día" "insert into extraction_plans (plan_date) values ((now() at time zone 'America/Tijuana')::date)"
q "update extraction_plans set status='done'"
eq "$(why)" nada "plan terminado: nada hasta mañana"
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status) values ('8','h','g:b','{}','pending')"
eq "$(why)" cola "hay publicaciones pagadas sin clasificar: se procesan"
eq "$($P -Atc "select fire_extraction_tick()")" "falta pg_net" "sin pg_net no emite pases"
$P -c "create schema net" -c "create table net.sent (url text, body jsonb)" -c "create function net.http_post(url text, body jsonb, headers jsonb, timeout_milliseconds int) returns bigint language sql as 'insert into net.sent values (url, body); select 1::bigint'"
eq "$($P -Atc "select fire_extraction_tick()")" cola "con pg_net llama a la app"
T=$($P -Atc "select body->>'token' from net.sent"); eq "$($P -Atc "select url from net.sent")" "https://renta.test/api/cron/extraction" "llama solo a la dirección configurada"
eq "$($P -Atc "select count(*) from extraction_ticks where token_hash like '%$T%'")" 0 "la base no guarda el pase, solo su huella"
eq "$(q "select coalesce(consume_extraction_tick('inventado'),'no')")" no "un pase inventado se rechaza"
eq "$(q "select consume_extraction_tick('$T')")/$(q "select coalesce(consume_extraction_tick('$T'),'no')")" "trabajo/no" "un pase sirve una sola vez"
$P -c "select fire_extraction_tick()" >/dev/null; T=$($P -Atc "select body->>'token' from net.sent offset 1"); $P -c "update extraction_ticks set created_at = now() - interval '11 minutes'"
eq "$(q "select coalesce(consume_extraction_tick('$T'),'no')")" no "un pase vencido se rechaza"
denied "la app no puede emitir pases" "select fire_extraction_tick()"
denied "solo direcciones https" "update apify_extraction_config set app_url='http://x'"
for r in anon authenticated; do for s in "select * from extraction_plans" "select * from extraction_ticks" "select consume_extraction_tick('x')" "select fire_extraction_tick()" "select * from fb_group_performance(30)"; do
  if $P -c "set role $r; $s" >/dev/null 2>&1; then fail "$r pudo: $s"; fi; done; ok "$r sin acceso al planificador"; done
L=$(q "select id from extraction_plans")
q "insert into import_requests (kind, status, account_id, plan_id, plan_batch) values ('scheduled','launching','$O','$L',0)"
denied "un lote del plan no se puede registrar dos veces" "insert into import_requests (kind, status, account_id, plan_id, plan_batch) values ('scheduled','launching','$O','$L',0)"
ok "las solicitudes del plan se registran"

# --- Pausa y reservas ---
q "update apify_extraction_config set planner_enabled=false"
denied "EN PAUSA la base rechaza un lote del plan" "insert into import_requests (kind, status, account_id, plan_id, plan_batch) values ('scheduled','launching','$O','$L',1)"
denied "EN PAUSA la base rechaza una recuperación" "insert into import_requests (kind, status, account_id) values ('recovery','launching','$O')"
q "insert into import_requests (kind, status, account_id, max_cost_usd) values ('manual','launching','$O',0.2)"; ok "una extracción manual, que decide el operador, sí se registra"
$P -c "insert into import_requests (kind, status) values ('manual','linked')" -f $M/20261229120000_extraction_planner.sql 2>/dev/null
eq "$(q "select count(*) filter (where settled_at is null)||'/'||count(*) filter (where max_cost_usd is null and settled_at is null) from import_requests where max_cost_usd is not null or status='linked'")" "1/0" "la migración no libera reservas"

# --- Prueba del reloj ---
denied "la prueba exige una dirección https simple" "select request_extraction_clock_test('https://x.test/otra?a=1')"
denied "la app no puede disparar la llamada directamente" "select fire_extraction_clock_test('https://x.test')"
$P -c "create schema if not exists cron" -c "create table if not exists cron.job (jobname text primary key, command text, active boolean default true)" \
  -c "create or replace function cron.schedule(n text, s text, c text) returns bigint language sql as 'insert into cron.job values (n, c) on conflict (jobname) do update set command = excluded.command; select 1::bigint'" \
  -c "create or replace function cron.unschedule(n text) returns boolean language sql as 'delete from cron.job where jobname = n; select true'"
q "select request_extraction_clock_test('https://renta.test')" >/dev/null
eq "$(q "select extraction_clock_status()->'test'->>'waiting'")" true "la prueba queda programada"
$P -c "$($P -Atc "select command from cron.job where jobname='renta-segura-prueba'")" >/dev/null
eq "$(q "select extraction_clock_status()->'test'->>'waiting'")" false "y se borra sola al ejecutarse"
T=$($P -Atc "select body->>'token' from net.sent order by ctid desc limit 1")
eq "$(q "select consume_extraction_tick('$T')")" prueba "el pase de prueba solo sirve para probar"
eq "$(q "select (extraction_clock_status()->'test'->>'answered') is not null")" t "queda constancia de la respuesta"
echo "SQL planificador: todas las pruebas pasaron"
