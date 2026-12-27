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
