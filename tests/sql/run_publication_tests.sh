#!/usr/bin/env bash
# Publicación inteligente en un Postgres local AISLADO (nunca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_publication_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=publication_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
P="psql -q -v ON_ERROR_STOP=1 -d $DB"; M=supabase/migrations; NEW=$M/20270105120000_publication_review.sql
{ $P -f tests/sql/supabase_env.sql; $P -f supabase/schema.sql; $P -f $M/20261128000000_apify_incremental_sync.sql; $P -f tests/sql/vault_env.sql; for f in 20261227120000_apify_accounts 20261228120000_apify_provisioning 20261229120000_extraction_planner 20261230120000_post_recovery 20261230130000_pause_gemini_where 20261231120000_pilot_metrics; do $P -f $M/$f.sql; done; } 2>/dev/null
if $P -f $NEW >/dev/null 2>&1; then echo "FAIL debía exigir la anterior"; exit 1; fi
$P -f $M/20261231130000_pilot_window.sql 2>/dev/null
ok() { echo "ok - $1"; }
fail() { echo "FAIL $1"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3 (esperado '$2', obtenido '$1')"; ok "$3"; }
s() { $P -Atc "set role service_role; $1"; }
OP="set role authenticated; set request.jwt.claims='{\"sub\":\"00000000-0000-0000-0000-000000000001\",\"email\":\"$($P -Atc "select (admin_emails())[1]")\"}'"
OTHER="set role authenticated; set request.jwt.claims='{\"sub\":\"00000000-0000-0000-0000-000000000002\",\"email\":\"otro@example.com\"}'"
id() { $P -Atc "select id from properties where title='$1'"; }
add() { $P -c "with p as (insert into properties (title, zone, location, price, source, needs_review, images, posted_at, import_flags) values ('$1','z','Mexicali',9000,'apify_facebook',true,'{a,b}',now()-interval '1 day','${2:-{\}}') returning id)
  insert into fb_scraped_posts (dedup_key, content_hash, group_key, raw, status, target_table, target_id, posted_at, decision) select '$1','h','g:a','{}','saved','properties',id,now(),'${3:-{\}}' from p"; }
kinds() { $P -Atc "select coalesce(string_agg(kind, ',' order by id), '') from publication_events where property_id='$1' and kind<>'recomendacion'"; }
rec() { s "select record_recommendations('[{\"property_id\":\"$1\",\"ready\":$2,\"score\":$3,\"reasons\":[],\"checks\":[],\"rules_version\":1}]')"; }

$P -c "insert into apify_extraction_config (actor_id,input,cron,timezone,pilot_from,pilot_until) values ('a','{\"resultsLimit\":9,\"onlyPostsNewerThan\":\"1 day\"}','0 0 * * *','America/Tijuana',current_date-3,current_date+3)"
add previa '{}' '{"revision":{"aprobada_por":"operador","aprobacion":"lote_autorizado","aprobada_at":"2026-12-29T17:27:32Z","motivos":["completa"]}}'
$P -c "update properties set needs_review=false"
STATS="select md5(coalesce(string_agg(x::text,'' order by x.group_key),'')) from (select group_key,useful,approved,potential,score_useful from fb_group_performance(90)) x"
VIEW="select md5(pg_get_viewdef('fb_post_outcomes'::regclass)||pg_get_functiondef('fb_group_performance(int)'::regprocedure)||pg_get_functiondef('record_property_review()'::regprocedure))"
B1=$($P -Atc "$STATS"); B2=$($P -Atc "$VIEW")
for _ in 1 2; do $P -f $NEW 2>/dev/null; done; ok "migración aplicada dos veces"
eq "$($P -Atc "$STATS")$($P -Atc "$VIEW")" "$B1$B2" "las estadísticas del planificador y su lógica quedan idénticas"
eq "$(kinds "$(id previa)")" aprobacion_bloque "lo ya autorizado en bloque entra al registro una sola vez"

# --- Quién aprobó ---
add una; add lote; add mantenimiento; add descartada
U=$(id una); L=$(id lote); T=$(id mantenimiento); D=$(id descartada)
eq "$($P -Atc "$OTHER; select publish_property('$U','x',1,'x')")" f "quien no es operador no publica"
eq "$($P -Atc "select needs_review||title from properties where id='$U'")$(kinds "$U")" "trueuna" "ni cambia ni deja rastro"
eq "$($P -Atc "$OP; select publish_property('$U','Una corregida',9500,'Centro')")" t "el operador publica una"
eq "$(kinds "$U")/$($P -Atc "select title||price||zone||needs_review from properties where id='$U'")" "aprobacion_individual/Una corregida9500Centrofalse" "individual, con sus correcciones"
$P -Atc "$OP; select publish_property('$L','lote',9000,'z','00000000-0000-0000-0000-0000000000aa'); update properties set needs_review=false where id='$T'; delete from properties where id='$D'" >/dev/null
eq "$(kinds "$L")/$(kinds "$T")/$(kinds "$D")" "aprobacion_bloque/aprobacion_sin_origen/descarte" "bloque, fuera del panel y descarte se distinguen"
eq "$($P -Atc "select actor from publication_events where property_id='$U'")" "$($P -Atc "select (admin_emails())[1]")" "queda quién fue"
eq "$($P -Atc "select review from fb_scraped_posts where dedup_key='una'")" aprobada "el registro anterior sigue funcionando"
$P -c "delete from properties where id='$U'"; eq "$(kinds "$U")" aprobacion_individual "borrar algo ya publicado no es un descarte"

# --- Recomendaciones ---
add nueva; N=$(id nueva)
eq "$(rec "$N" true 95)$(rec "$N" true 95)$(rec "$N" false 60)$(rec "$N" true 95)" 1011 "solo se anota lo que cambia"
eq "$(rec "$L" true 95)" 0 "lo ya publicado no recibe recomendaciones"

# --- Interruptor ---
auto() { s "select auto_publish_property('$1')"; }
eq "$($P -Atc "select auto_enabled from publication_settings")$(auto "$N")" ff "nace apagada y no publica"
no_enciende() { if s "select set_auto_publication(true,'op')" >/dev/null 2>&1; then fail "$1"; fi; ok "$1"; }
no_enciende "no se enciende durante el piloto"
$P -c "update apify_extraction_config set pilot_ended_at=now()"
no_enciende "ni sin separar antes el aprendizaje"
if s "update publication_settings set auto_enabled=true" >/dev/null 2>&1; then fail "saltarse el interruptor"; fi; ok "el servidor no puede saltarse el interruptor"
$P -c "update publication_settings set learning_separated=true"
eq "$(s "select set_auto_publication(true,'op')")" t "con todo cumplido, sí"
$P -c "update apify_extraction_config set pilot_ended_at=null"; eq "$(auto "$N")" f "si vuelve a haber piloto, no publica aunque esté encendida"
$P -c "update apify_extraction_config set pilot_ended_at=now()"

# --- Cada propiedad se vuelve a comprobar en la base ---
add sinrec; eq "$(auto "$(id sinrec)")" f "sin recomendación"
add rev; rec "$(id rev)" false 90 >/dev/null; eq "$(auto "$(id rev)")" f "recomendada para revisión"
add baja; rec "$(id baja)" true 79 >/dev/null; eq "$(auto "$(id baja)")" f "puntuación insuficiente"
for f in recuperada posible_repetida posible_vencida confirmar_vigencia precio_dudoso sin_fotos revertida; do add "f$f" "{$f}"; rec "$(id "f$f")" true 100 >/dev/null; [ "$(auto "$(id "f$f")")" = f ] || fail "publicó $f"; done; ok "ninguna con avisos"
add hist '{}' '{"recovered":true}'; rec "$(id hist)" true 100 >/dev/null; eq "$(auto "$(id hist)")" f "recuperada aunque le falte el aviso"
for c in "price=null" "images='{a}'" "posted_at=now()-interval '8 days'" "posted_at=null" "source=null" "possible_duplicate_of='$L'"; do add tmp; I=$(id tmp); rec "$I" true 100 >/dev/null; $P -c "update properties set $c where id='$I'"; [ "$(auto "$I")" = f ] || fail "publicó con $c"; $P -c "delete from properties where id='$I'" -c "delete from fb_scraped_posts where dedup_key='tmp'"; done; ok "ni incompletas, antiguas, ajenas o parecidas"
eq "$(auto "$N")$(auto "$N")/$(kinds "$N")" "tf/aprobacion_automatica" "la que cumple todo, una sola vez y como automática"

# --- Revertir ---
rv() { s "select revert_auto_publication('$1','op@x')"; }
eq "$(rv "$L")" f "no revierte lo que aprobó una persona"
eq "$(rv "$N")$(rv "$N")/$(kinds "$N")" "tf/aprobacion_automatica,reversion" "revierte lo automático, una vez"
eq "$($P -Atc "select p.needs_review||'/'||p.import_flags::text||'/'||coalesce(s.review,'-') from properties p join fb_scraped_posts s on s.target_id=p.id where p.id='$N'")" "true/{revertida}/-" "vuelve a pendientes, entera y sin constar como aprobada"
eq "$($P -Atc "set role anon; select count(*) from properties where id='$N'")" 0 "y el público deja de verla"
$P -c "update properties set import_flags='{}' where id='$N'"; rec "$N" true 99 >/dev/null; eq "$(auto "$N")" f "no se vuelve a publicar sola"
$P -Atc "$OP; select publish_property('$N','nueva',9000,'z')" >/dev/null; eq "$(kinds "$N")" "aprobacion_automatica,reversion,aprobacion_individual" "una persona sí puede"
eq "$(s "select set_auto_publication(false,'op')")" f "apagar siempre se puede"

for r in anon authenticated; do for q in "select * from publication_events" "select * from publication_settings" "select record_recommendations('[]')" "select set_auto_publication(true,'x')" "select auto_publish_property('$N')" "select revert_auto_publication('$N','x')" "select auto_publication_blocker()" "select log_publication_decision()"; do
  if $P -c "set role $r; $q" >/dev/null 2>&1; then fail "$r pudo: $q"; fi; done; ok "$r sin acceso"; done
if s "delete from publication_events" >/dev/null 2>&1; then fail "borró el registro"; fi; ok "el registro no se puede borrar ni desde el servidor"
echo "SQL publicación: todas las pruebas pasaron"
