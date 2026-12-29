#!/usr/bin/env bash
# Medición del piloto en un Postgres local AISLADO (nunca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_pilot_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=pilot_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
P="psql -q -v ON_ERROR_STOP=1 -d $DB"; M=supabase/migrations; NEW=$M/20261231120000_pilot_metrics.sql
{ $P -f tests/sql/supabase_env.sql; $P -f supabase/schema.sql; $P -f $M/20261128000000_apify_incremental_sync.sql; $P -f tests/sql/vault_env.sql; $P -f $M/20261227120000_apify_accounts.sql; $P -f $M/20261228120000_apify_provisioning.sql; $P -f $M/20261229120000_extraction_planner.sql; } 2>/dev/null
if $P -f $NEW >/dev/null 2>&1; then echo "FAIL debía exigir la anterior"; exit 1; fi
$P -f $M/20261230120000_post_recovery.sql -f $M/20261230130000_pause_gemini_where.sql 2>/dev/null
q() { $P -Atc "set role service_role; $1"; }
ok() { echo "ok - $1"; }
fail() { echo "FAIL $1"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3 (esperado '$2', obtenido '$1')"; ok "$3"; }

O=$($P -Atc "insert into apify_accounts (label, is_original, is_active) values ('o', true, true) on conflict do nothing; select id from apify_accounts limit 1")
$P -c "insert into apify_extraction_config (actor_id,input,cron,timezone) values ('a','{\"resultsLimit\":9,\"onlyPostsNewerThan\":\"1 day\"}','0 0 * * *','America/Tijuana')" -c "insert into fb_groups (group_key, url) values ('g:a','https://www.facebook.com/groups/a'),('g:b','https://www.facebook.com/groups/b')"
R=$($P -Atc "insert into apify_sync_runs (apify_run_id, account_id, run_kind, status, posts_extracted, cost_usd, group_stats) values ('r','$O','scheduled','succeeded',12,0.12,'[{\"group_key\":\"g:a\",\"extracted\":10,\"new\":8},{\"group_key\":\"g:b\",\"extracted\":2,\"new\":2}]') returning id")
$P -c "insert into apify_sync_runs (apify_run_id, account_id, run_kind, status, posts_extracted, cost_usd) values ('mala','$O','scheduled','failed',0,0.005)"
PL=$($P -Atc "insert into extraction_plans (plan_date, status) values ((now() at time zone 'America/Tijuana')::date,'done') returning id")
$P -c "insert into import_requests (apify_run_id, kind, status, plan_id, plan_batch) values ('r','manual','linked','$PL',0)"
# add <clave> <grupo> <needs_review> <avisos> <recovered> <horas de antigüedad al llegar>
add() { $P -c "with p as (insert into properties (title, zone, location, source, needs_review, import_flags) values ('$1','z$1','Mexicali','apify_facebook',$3,'$4') returning id)
  insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, target_table, target_id, first_seen_run, posted_at, decision) select '$1','h','$2','{}','saved','properties',id,'$R', now()-interval '$6 hours', jsonb_build_object('recovered',$5) from p"; }
add aprobada g:a false '{}' false 2
add nueva g:a true '{}' false 4
add vieja g:a true '{confirmar_vigencia}' false 200
add dudosa g:a true '{posible_repetida}' false 1
add historial g:a true '{recuperada,sin_fotos}' true 1
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, first_seen_run, posted_at) values ('no','h','g:a','{}','ignored','$R',now()),('espera','h','g:a','{}','pending','$R',now()),('no2','h','g:a','{}','ignored','$R',now())"
$P -c "insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, first_seen_run, posted_at, decision) select 'copia','h','g:b','{}','duplicate','$R',now(), jsonb_build_object('property_id', id) from properties where title='aprobada'"
BEFORE=$($P -Atc "select md5((select string_agg(x::text,'' order by x.id) from (select id,status,raw,decision,target_id from fb_scraped_posts) x)||(select string_agg(p::text,'' order by id) from properties p))")
for _ in 1 2; do $P -f $NEW 2>/dev/null; done; ok "migración aplicada dos veces"
eq "$($P -Atc "select md5((select string_agg(x::text,'' order by x.id) from (select id,status,raw,decision,target_id from fb_scraped_posts) x)||(select string_agg(p::text,'' order by id) from properties p))")" "$BEFORE" "no cambia publicaciones ni propiedades"

out() { q "select string_agg(o.outcome||':'||o.learns||':'||o.brand_new, ' ' order by s.dedup_key) from fb_post_outcomes o join fb_scraped_posts s using (id) where s.dedup_key in ($1)"; }
eq "$(out "'aprobada','nueva'")" "aprobada:true:true potencial:true:true" "aprobada y borrador nuevo se distinguen, y los dos son recientes"
eq "$(out "'dudosa','historial','vieja'")" "en_duda:false:false recuperada:false:false en_duda:false:false" "lo repetido, antiguo o recuperado sin revisar no enseña nada ni cuenta como nuevo"
eq "$(out "'copia','espera','no'")" "repetida:true:false sin_decidir:false:false no_sirve:true:false" "lo que no sirvió sí cuenta; lo que espera, no"
F="select useful||'/'||approved||'/'||potential||'/'||recovered||'/'||doubtful||'/'||brand_new||'/'||extracted||'/'||repeated from fb_group_performance(30) where group_key='g:a'"
eq "$(q "$F")" "2/1/1/1/2/2/10/2" "cada concepto por separado"
S="select round(score_useful,2)||'/'||round(score_extracted,2) from fb_group_performance(30) where group_key='g:a'"
eq "$(q "$S")" "1.82/6.00" "aprende de 4 comprobadas y 2 pagadas repetidas; la pendiente vale lo que se suele aprobar"
eq "$(q "select cross_duplicates from fb_group_performance(30) where group_key='g:b'")" 1 "repetida entre grupos"

# --- Lo que decide el operador ---
$P -c "update properties set needs_review=false where title='historial'"
eq "$(q "select review from fb_scraped_posts where dedup_key='historial'")" aprobada "aprobar queda registrado"
eq "$(q "select useful||'/'||approved||'/'||recovered||'/'||brand_new from fb_group_performance(30) where group_key='g:a'")" "3/2/1/2" "una recuperada aprobada suma, sin pasar por nueva"
$P -c "delete from properties where title='historial'"
eq "$(out "'historial'")" "aprobada:true:false" "eliminarla después (se rentó) no borra ese mérito"
$P -c "delete from properties where title in ('nueva')"
eq "$(out "'nueva'")" "descartada:true:false" "descartar un borrador nuevo cuenta en contra"
$P -c "delete from properties where title in ('vieja')"
add hist2 g:a true '{recuperada}' true 1; $P -c "delete from properties where title='hist2'"
eq "$(out "'hist2'")" "descartada:false:false" "descartar una recuperada del historial no castiga al grupo"
$P -c "update properties set possible_duplicate_of=(select id from properties where title='aprobada'), needs_review=true where title='dudosa'" -c "update fb_scraped_posts set group_key='g:b' where dedup_key='dudosa'" -c "delete from properties where title='dudosa'"
eq "$(q "select o.outcome||'/'||o.twin_group from fb_post_outcomes o join fb_scraped_posts s using (id) where dedup_key='dudosa'")" "repetida/g:a" "descartar una posible repetida la confirma, con su grupo de origen"
$P -c "insert into properties (title, zone, location) values ('manual','z','Mexicali')" -c "delete from properties where title='manual'"; ok "borrar un anuncio propio no estorba"

# --- Corridas ---
eq "$(q "select extracted||'/'||new_posts||'/'||repeated||'/'||approved||'/'||discarded||'/'||undecided||'/'||cost_usd||'/'||(plan_date is not null)||'/'||freshness_hours from extraction_run_results(7) where group_key='g:a'")" "10/8/2/2/3/1/0.10000/true/1.5" "resultado de la corrida por grupo, con su parte del costo y su plan"
eq "$(q "select count(*)||'/'||sum(cost_usd) from extraction_run_results(7)")" "3/0.12500" "la corrida fallida también aparece y ningún costo se cuenta doble"
$P -c "update apify_sync_runs set started_at=now()-interval '8 days'"
eq "$(q "select count(*) from extraction_run_results(7)")" 0 "solo los días pedidos"

$P -c "insert into extraction_ticks (token_hash) values ('h')"; q "update extraction_ticks set result='{\"state\":\"terminado\"}' where token_hash='h'"; ok "el servidor anota la respuesta del planificador"
for r in anon authenticated; do for s in "select * from fb_post_outcomes" "select * from fb_group_performance(1)" "select * from extraction_run_results(1)" "select record_property_review()"; do
  if $P -c "set role $r; $s" >/dev/null 2>&1; then fail "$r pudo: $s"; fi; done; ok "$r sin acceso"; done
# --- Fin del piloto ---
W=$M/20261231130000_pilot_window.sql; for _ in 1 2; do $P -f $W 2>/dev/null; done
E="select end_extraction_pilot()"; on() { $P -Atc "select planner_enabled||'/'||(pilot_ended_at is not null) from apify_extraction_config"; }
$P -c "update apify_extraction_config set planner_enabled=true"; $P -Atc "$E" >/dev/null; eq "$(on)" "true/false" "sin fechas no pausa nada"
$P -c "update apify_extraction_config set pilot_from=(now() at time zone timezone)::date-6, pilot_until=(now() at time zone timezone)::date"; $P -Atc "$E" >/dev/null; eq "$(on)" "true/false" "el último día todavía se extrae"
$P -c "update apify_extraction_config set pilot_until=pilot_until-1"; $P -Atc "$E" >/dev/null; eq "$(on)" "false/true" "al terminar se pausa y queda la fecha"
if q "insert into import_requests (kind, status) values ('scheduled','launching')" >/dev/null 2>&1; then fail "pausado no debía lanzar"; fi; ok "y la base rechaza nuevas corridas"
$P -c "update apify_extraction_config set planner_enabled=true"; $P -Atc "$E" >/dev/null; eq "$(on)" "true/true" "si después se decide continuar, no lo vuelve a apagar"
for r in anon authenticated service_role; do if $P -c "set role $r; $E" >/dev/null 2>&1; then fail "$r pudo cerrar el piloto"; fi; done; ok "solo el reloj lo cierra"
echo "SQL piloto: todas las pruebas pasaron"
