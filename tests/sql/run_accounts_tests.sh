#!/usr/bin/env bash
# Cuentas de Apify, en un Postgres local AISLADO (nunca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_accounts_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=apify_accounts_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
P="psql -q -v ON_ERROR_STOP=1 -d $DB"
M=supabase/migrations
{ $P -f tests/sql/supabase_env.sql; $P -f supabase/schema.sql; $P -f $M/20261128000000_apify_incremental_sync.sql; } 2>/dev/null
q() { $P -Atc "set role service_role; $1" ; }
ok() { echo "ok - $1"; }
fail() { echo "FAIL $1"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3 (esperado '$2', obtenido '$1')"; ok "$3"; }
denied() { if q "$2" >/dev/null 2>&1; then fail "$1"; fi; ok "$1"; }

if $P -f $M/20261227120000_apify_accounts.sql >/dev/null 2>&1; then fail "sin Vault debía detenerse"; fi
eq "$($P -Atc "select to_regclass('public.apify_accounts') is null")" t "sin Vault se detiene sin crear nada"
$P -f tests/sql/vault_env.sql
$P -c "insert into apify_sync_runs (apify_run_id, posts_extracted, status, started_at) values ('r1', 30, 'succeeded', '2026-12-01T12:00Z'), ('r2', 20, 'failed', '2026-12-02T12:00Z')"
for _ in 1 2; do $P -f $M/20261227120000_apify_accounts.sql 2>/dev/null; done
ok "migración aplicada dos veces"
eq "$(q "select label||is_original||is_active||limits_managed from apify_accounts")" "Cuenta principaltruetruefalse" "la original queda activa y con límites de Vercel"
eq "$(q "select count(*) from apify_sync_runs r join apify_accounts a on a.id=r.account_id and a.is_original")" 2 "el historial previo se asigna a la original"
O=$(q "select id from apify_accounts")

new() { q "select create_apify_account('$1','tok-$2','sec-$2','task-$2','user-$2','u$2',4,true,'op@x.com','ref')"; }
A=$(new "Negocio" A)
eq "$(q "select token||'|'||webhook_secret from get_apify_account_secrets('$A')")" "tok-A|sec-A" "las credenciales se recuperan"
eq "$($P -Atc "select count(*) from apify_accounts a where a::text ~ 'tok-|sec-'")" 0 "la tabla no contiene credenciales"
denied "nombre repetido (sin distinguir mayúsculas)" "select create_apify_account(' NEGOCIO ','t','s','k','user-Z','z',4,true,'op','')"
denied "misma cuenta de Apify dos veces" "select create_apify_account('Otra','t','s','k','user-A','z',4,true,'op','')"
denied "sin quien confirme la autorización" "select create_apify_account('Otra','t','s','k','user-Z','z',4,true,'','')"
denied "tope en cero" "select create_apify_account('Otra','t','s','k','user-Z','z',0,true,'op','')"
eq "$($P -Atc "select count(*) from vault.secrets")" 2 "un alta fallida no deja secretos huérfanos"
if $P -c "update apify_accounts set authorization_confirmed_at = null where id='$A'" 2>/dev/null; then fail "adicional sin autorización"; fi
ok "la base exige autorización en las adicionales"

denied "no se elimina la original" "select delete_apify_account('$O')"
q "select activate_apify_account('$A')" >/dev/null
eq "$(q "select string_agg(label, ',') from apify_accounts where is_active")" Negocio "al activar queda una sola activa"
denied "no se elimina la activa" "select delete_apify_account('$A')"
denied "activar una inexistente" "select activate_apify_account(gen_random_uuid())"
eq "$(q "select label from apify_accounts where is_active")" Negocio "un cambio fallido conserva la activa"
for i in 1 2 3 4 5 6; do q "select activate_apify_account('$A')" >/dev/null & q "select activate_apify_account('$O')" >/dev/null & done; wait
eq "$(q "select count(*) from apify_accounts where is_active")" 1 "12 cambios simultáneos: siempre una activa"
q "select activate_apify_account('$O')" >/dev/null

q "select set_apify_account_token('$A','tok-A2',null,null,'user-A','uA')" >/dev/null
eq "$(q "select token||'|'||webhook_secret from get_apify_account_secrets('$A')")" "tok-A2|sec-A" "cambiar el token conserva el secreto del webhook"
denied "la original no migra a medias" "select set_apify_account_token('$O','tok-O',null,null,'user-O','uO')"
q "select set_apify_account_token('$O','tok-O','sec-O','task-O','user-O','uO')" >/dev/null
eq "$(q "select token||'|'||webhook_secret from get_apify_account_secrets('$O')")" "tok-O|sec-O" "la original puede pasar sus credenciales al panel"

eq "$(q "select record_apify_run_costs('$O','{\"r1\":0.21,\"r2\":0.1,\"ajena\":9}')")" 2 "costos guardados por corrida"
eq "$(q "select record_apify_run_costs('$A','{\"r1\":5}')")" 0 "una cuenta no altera costos de otra"
eq "$(q "select runs||'/'||failed||'/'||posts||'/'||cost_usd||'/'||runs_without_cost from apify_account_history()")" "2/1/50/0.31/0" "historial mensual por cuenta"

$P -c "insert into apify_sync_runs (apify_run_id, account_id) values ('r3','$A')"
q "select delete_apify_account('$A')" >/dev/null
eq "$($P -Atc "select count(*) from vault.secrets where secret like '%-A%'")" 0 "al eliminar se borran sus credenciales"
eq "$(q "select count(*) from get_apify_account_secrets('$A')")" 0 "una cuenta eliminada ya no entrega credenciales"
eq "$(q "select a.label from apify_sync_runs r join apify_accounts a on a.id=r.account_id where r.apify_run_id='r3'")" Negocio "su historial se conserva"
new "Negocio" A >/dev/null; ok "se puede volver a registrar"

for r in anon authenticated; do
  for s in "select 1 from apify_accounts" "update apify_accounts set label='x'" "select get_apify_account_secrets('$O')" "select activate_apify_account('$O')" "select delete_apify_account('$O')" "select set_apify_account_token('$O','x','x','x','x','x')" "select create_apify_account('x','x','x','x','x','x',1,true,'x','x')" "select apify_account_history()" "select record_apify_run_costs('$O','{}')" "select * from vault.decrypted_secrets"; do
    if $P -c "set role $r; $s" >/dev/null 2>&1; then fail "$r pudo: $s"; fi
  done
  ok "$r sin acceso a cuentas ni credenciales"
done
echo "SQL cuentas: todas las pruebas pasaron"

# ---- Configuración central y aprovisionamiento (20261228120000) ----
A=$(q "select id from apify_accounts where label='Negocio' and deleted_at is null")
P2=$M/20261228120000_apify_provisioning.sql
$P -c "insert into import_requests (kind, status, apify_run_id) values ('manual', 'linked', 'r1'), ('manual', 'failed', null)"
$P -c "update apify_sync_runs set account_id = '$A' where apify_run_id = 'r1'"
for _ in 1 2; do $P -f $P2 2>/dev/null; done
ok "migración de aprovisionamiento aplicada dos veces"
eq "$(q "select string_agg(setup_status, ',') from apify_accounts where deleted_at is null")" "$(q "select string_agg('ready', ',') from apify_accounts where deleted_at is null")" "las cuentas existentes quedan listas"
eq "$(q "select count(*) from import_requests where (apify_run_id = 'r1' and account_id = '$A') or (apify_run_id is null and account_id = '$O')")" 2 "cada solicitud previa hereda la cuenta de su corrida o la original"
C=$(new "Vacía" C)
eq "$(q "select setup_status from apify_accounts where id='$C'")" pending "una cuenta nueva empieza pendiente"

init() { echo "select init_apify_extraction('{\"actor_id\":\"act\",\"input\":$1,\"cron\":\"0 0 * * *\",\"timezone\":\"America/Tijuana\",\"default_budget_usd\":4}', '$2')"; }
GOOD='{"resultsLimit":9,"onlyPostsNewerThan":"1500 minutes"}'
GR='[{"group_key":"g:1","url":"https://www.facebook.com/groups/1"},{"group_key":"g:2","url":"https://www.facebook.com/groups/2"}]'
for bad in '{}' '{"resultsLimit":1000,"onlyPostsNewerThan":"1 day"}' '{"resultsLimit":"9","onlyPostsNewerThan":"1 day"}' '{"resultsLimit":9}' '{"resultsLimit":9,"onlyPostsNewerThan":"1 day","startUrls":[]}'; do
  denied "configuración inválida rechazada: ${bad:0:40}" "$(init "$bad" "$GR")"
done
denied "sin grupos no se inicializa" "$(init "$GOOD" '[]')"
denied "un enlace que no es de un grupo se rechaza" "$(init "$GOOD" '[{"group_key":"g:1","url":"https://evil.com/groups/1"}]')"
eq "$(q "select count(*) from apify_extraction_config")" 0 "una inicialización fallida no deja nada a medias"
q "insert into fb_group_checkpoints (group_key, needs_recovery, recovery_from, last_success_at) values ('g:1', true, now() - interval '20 days', now() - interval '10 days')"
eq "$(q "$(init "$GOOD" "$GR")")" t "configuración y grupos iniciales en una transacción"
eq "$(q "$(init "$GOOD" '[{"group_key":"g:9","url":"https://www.facebook.com/groups/9"}]')")/$(q "select count(*) from fb_groups")" "f/2" "inicializar otra vez no cambia nada"
eq "$(q "select needs_recovery from fb_group_checkpoints where group_key='g:1'")" t "inicializar conserva los checkpoints"
V=$(q "select version from apify_extraction_config")
q "update fb_groups set status='paused' where group_key='g:1'"
eq "$(q "select version > $V from apify_extraction_config")" t "cambiar un grupo sube la versión de la configuración"
q "update fb_groups set status='active' where group_key='g:1'"
eq "$(q "select needs_recovery from fb_group_checkpoints where group_key='g:1'")" f "reactivar tras una pausa larga no arrastra el hueco"
q "update fb_group_checkpoints set needs_recovery=true, last_success_at=now() where group_key='g:1'; update fb_groups set status='paused' where group_key='g:1'; update fb_groups set status='active' where group_key='g:1'"
eq "$(q "select needs_recovery from fb_group_checkpoints where group_key='g:1'")" t "una pausa breve sí conserva el hueco pendiente"
denied "un máximo fuera de rango se rechaza" "update fb_groups set results_limit=500 where group_key='g:1'"
q "insert into apify_sync_runs (apify_run_id, account_id, status, posts_extracted, cost_usd, group_stats) values ('h1','$O','succeeded',10,0.10,'[{\"group_key\":\"g:1\",\"extracted\":8,\"new\":5},{\"group_key\":\"g:2\",\"extracted\":2,\"new\":0}]')"
eq "$(q "select string_agg(group_key||'='||extracted_30d||'/'||new_30d||'/'||round(cost_30d,2), ' ' order by group_key) from fb_group_history()")" "g:1=8/5/0.08 g:2=2/0/0.02" "historial individual con su parte del costo"
for r in anon authenticated; do if $P -c "set role $r; select * from fb_groups" >/dev/null 2>&1; then fail "$r lee los grupos"; fi; done
ok "clientes sin acceso a los grupos"
for r in anon authenticated; do
  if $P -c "set role $r; select * from apify_extraction_config" >/dev/null 2>&1; then fail "$r lee la configuración"; fi
  if $P -c "set role $r; select switch_apify_account('$A','$O','x','y')" >/dev/null 2>&1; then fail "$r cambia la cuenta"; fi
done
ok "clientes sin acceso a la configuración ni al cambio de cuenta"

q "select * from begin_apify_sync_run('n1','E','$A')" >/dev/null
eq "$(q "select account_id from apify_sync_runs where apify_run_id='n1'")" "$A" "la corrida nace con su cuenta"
denied "una corrida no puede pasar a otra cuenta" "select * from begin_apify_sync_run('n1','E','$C')"
eq "$(q "select proceed from begin_apify_sync_run('n1','E','$A')")" f "la segunda entrega del mismo webhook no se procesa"
q "insert into import_requests (kind, status, account_id, requested_input) values ('manual','launching','$A','{\"onlyPostsNewerThan\":\"2026-12-01\"}')"
eq "$(q "select count(*) from resolve_import_request('x1', now(), '2026-12-01', '{}', '$C')")" 0 "otra cuenta no reclama la solicitud"
eq "$(q "select kind from resolve_import_request('x2', now(), '2026-12-01', '{}', '$A')")" manual "su cuenta sí la reclama"
q "select * from begin_apify_sync_run('viejo','E')" >/dev/null
ok "la función anterior sigue disponible para el código desplegado"

q "update fb_group_checkpoints set needs_recovery=true, recovery_blocked=false, last_success_at=now() - interval '1 hour' where group_key='g:1'; update fb_groups set status='active', deleted_at=null where group_key='g:1'"
RQ=$(q "insert into import_requests (kind, status, group_key, account_id) values ('recovery','launching','g:1','$A') returning id" | head -1)
need() { q "select recovery_still_needed('$RQ')"; }
eq "$(need)" t "recuperación vigente: sigue haciendo falta"
q "update fb_group_checkpoints set needs_recovery=false where group_key='g:1'"; eq "$(need)" f "si otra corrida cerró el hueco, ya no"
q "update fb_group_checkpoints set needs_recovery=true, last_success_at=now() + interval '1 second' where group_key='g:1'"; eq "$(need)" f "si el grupo se leyó después de pedirla, ya no"
q "update fb_group_checkpoints set last_success_at=now() - interval '1 hour' where group_key='g:1'; update fb_groups set status='paused' where group_key='g:1'"; eq "$(need)" f "si el grupo se pausó, ya no"
q "update fb_groups set status='active' where group_key='g:1'; insert into import_requests (kind, status, group_key, account_id) values ('recovery','linked','g:1','$A')"; eq "$(need)" f "si otra recuperación del grupo está en curso, ya no"
denied "un costo máximo negativo se rechaza" "update import_requests set max_cost_usd=-1"
LOCK="'apify-account-ops'"
denied "sin bloqueo no se cambia de cuenta" "select switch_apify_account('$A','$O',$LOCK,'h1')"
q "select acquire_apify_sync_lock($LOCK,'h1',60)" >/dev/null
denied "otro proceso no puede usar el bloqueo" "select switch_apify_account('$A','$O',$LOCK,'h2')"
denied "si la activa ya no es la comprobada, no se cambia" "select switch_apify_account('$A','$C',$LOCK,'h1')"
q "select switch_apify_account('$A','$O',$LOCK,'h1')" >/dev/null
eq "$(q "select id from apify_accounts where is_active")" "$A" "con bloqueo y origen correctos, cambia"
$P -c "update apify_sync_locks set expires_at = now() - interval '1 second'"
denied "un bloqueo vencido no sirve" "select switch_apify_account('$O','$A',$LOCK,'h1')"
q "select acquire_apify_sync_lock($LOCK,'fin',60)" >/dev/null
D=$(mktemp -d)
for i in $(seq 12); do q "select acquire_apify_sync_lock('carrera','h$i',60)" >"$D/$i" & done; wait
eq "$(cat "$D"/* | grep -c '^t$')" 1 "12 procesos piden el bloqueo a la vez: solo uno lo obtiene"
echo "SQL aprovisionamiento: todas las pruebas pasaron"
