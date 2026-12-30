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
kinds() { $P -Atc "select coalesce(string_agg(kind, ',' order by id), '') from publication_events where property_id='$1' and kind not in ('recomendacion','evaluacion')"; }
# rec <id> <lista> <puntos> [reglas] [motivos]: evalúa con el catálogo de este momento.
rec() { s "select record_recommendations('[{\"property_id\":\"$1\",\"ready\":$2,\"score\":$3,\"reasons\":[${5:-}],\"checks\":[],\"rules_version\":${4:-1}}]', catalog_version())"; }
fp() { $P -Atc "select fingerprint from publication_checks where property_id='$1'"; }
# ev <id> <veredicto> [huella] [lote]
ev() { s "select count(*) from save_evaluations('[{\"property_id\":\"$1\",\"verdict\":\"$2\",\"fingerprint\":\"${3:-$(fp "$1")}\"}]','op@x','${4:-$(cat /proc/sys/kernel/random/uuid)}')"; }
acc() { $P -Atc "select a->'evaluations'->>'right'||'/'||(a->'evaluations'->>'wrong')||'/'||(a->'evaluations'->>'missed')||'/'||(a->'evaluations'->>'held') from publication_accuracy() a"; }
other() { $P -Atc "select a->'$1'->>'right'||'/'||(a->'$1'->>'wrong')||'/'||(a->'$1'->>'missed')||'/'||(a->'$1'->>'held') from publication_accuracy() a"; }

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

V=$($P -Atc "select catalog_version()"); add otra
eq "$(s "select coalesce(record_recommendations('[{\"property_id\":\"$N\",\"ready\":true,\"score\":99,\"reasons\":[],\"checks\":[],\"rules_version\":1}]','$V')::text,'rechazada')")" rechazada "si entró otra propiedad mientras se evaluaba, no anota nada"
V=$($P -Atc "select catalog_version()"); $P -c "update properties set needs_review=false where title='otra'"; eq "$($P -Atc "select catalog_version()")" "$V" "publicar no invalida lo comprobado"
eq "$($P -Atc "set timezone='Asia/Tokyo'; select catalog_version()")" "$V" "ni depende de la zona horaria"

# --- Revisión rápida ---
add e1; add e2; add e3; add e4; for i in 1 2; do rec "$(id e$i)" true 95 >/dev/null; done; for i in 3 4; do rec "$(id e$i)" false 70 1 '"pocas_fotos"' >/dev/null; done
E1=$(id e1); E2=$(id e2); E3=$(id e3); E4=$(id e4); LOTE=00000000-0000-0000-0000-0000000000bb
rows() { local o=""; while [ $# -gt 0 ]; do o="$o{\"property_id\":\"$1\",\"verdict\":\"$2\",\"fingerprint\":\"$(fp "$1")\"},"; shift 2; done; echo "[${o%,}]"; }
SAVE="select count(*) from save_evaluations('$(rows "$E1" correcta "$E2" revisar "$E3" correcta "$E4" incorrecta)','op@x','$LOTE')"
eq "$(s "$SAVE")$(s "$SAVE")" 40 "cuatro juntas, una fila por propiedad; reintentar el envío no duplica"
eq "$($P -Atc "select count(*)||'/'||count(distinct property_id)||'/'||min(actor)||'/'||(select count(*) from properties where title in ('e1','e2','e3','e4') and needs_review) from publication_events where kind='evaluacion'")" "4/4/op@x/4" "cada una con su autor, y ninguna se publica"
eq "$(acc)" "1/1/1/1" "acierto, error, válida que se dejaba fuera y bien retenida; «revisar» una recomendada es un error"
eq "$($P -Atc "select publication_accuracy()->'missedReasons'")" '{"pocas_fotos": 1}' "y qué regla dejó fuera la válida"
ev "$E1" correcta >/dev/null; ev "$E1" correcta >/dev/null; eq "$(acc)" "1/1/1/1" "evaluar otra vez la misma no aumenta la muestra"
ev "$E2" correcta >/dev/null; eq "$(acc)" "2/0/1/1" "vale la última opinión"
$P -Atc "$OP; select publish_property('$E1','e1',9000,'z')" >/dev/null; $P -c "delete from properties where id='$E4'"; eq "$(acc)|$(other individual)" "2/0/1/1|0/0/0/0" "publicarla o descartarla después no la cuenta dos veces"
eq "$(ev "$E3" correcta inventada)" 0 "no acepta una evaluación de otra versión del anuncio"
H=$(fp "$E3"); $P -c "update properties set price=1 where id='$E3'"; eq "$(ev "$E3" incorrecta "$H")" 0 "ni si el anuncio cambió desde que se mostró"
eq "$(ev "$E1" incorrecta)" 0 "ni sobre algo ya publicado"
if s "select * from save_evaluations('[{\"property_id\":\"$E2\",\"verdict\":\"x\",\"fingerprint\":\"$(fp "$E2")\"}]','o','$LOTE')" >/dev/null 2>&1; then fail "aceptó una opinión inexistente"; fi; ok "solo tres respuestas posibles"
# Historial evaluado fuera
hist() { $P -Atc "select import_evaluations('$1','op@x')"; }
U1=00000000-0000-0000-0000-0000000000d1; U2=00000000-0000-0000-0000-0000000000d2
fila() { echo "{\"id\":\"$1\",\"origin\":\"$2\",\"ready\":$3,\"score\":90,\"rules_version\":${5:-1},\"verdict\":\"$4\",\"at\":\"2026-12-30T05:00:00Z\"}"; }
LISTA="[$(fila $U1 historica true correcta),$(fila $U2 descartada false correcta),$(fila "$E2" historica true incorrecta)]"
eq "$(hist "$LISTA")$(hist "$LISTA")" 30 "se importa una vez por caso; repetir no duplica"
eq "$(acc)|$($P -Atc "select (a->>'historical')||'/'||(a->'discarded'->>'evaluated')||'/'||(a->'discarded'->>'valid') from publication_accuracy() a")" "3/0/1/1|1/1/1" "la histórica suma, la descartada se cuenta aparte y una actual pesa más que la histórica del mismo anuncio"
eq "$(hist "[$(fila 00000000-0000-0000-0000-0000000000d3 actual true correcta)]")" 0 "no se puede importar como si fuera actual"
eq "$(hist "[$(fila 00000000-0000-0000-0000-0000000000d4 historica true correcta 9)]")$(acc)" "13/0/1/1" "con otras reglas se guarda, pero no cuenta"
if s "select import_evaluations('[]','x')" >/dev/null 2>&1; then fail "el servidor pudo importar"; fi; ok "ni el servidor puede importar evaluaciones"
$P -c "delete from publication_events where origin<>'actual'"
# Decisiones de siempre, aparte
add i1; add i2; add b1; add s1; for t in i1 i2 b1; do rec "$(id $t)" true 90 >/dev/null; done; add i3; rec "$(id i3)" false 50 >/dev/null
$P -Atc "$OP; select publish_property('$(id i1)','i1',9000,'z'); select publish_property('$(id i3)','i3',9000,'z'); select publish_property('$(id s1)','s1',9000,'z'); select publish_property('$(id b1)','b1',9000,'z','00000000-0000-0000-0000-0000000000cc')" >/dev/null; $P -c "delete from properties where title='i2'"
eq "$(other individual)|$(other bulk)|$(acc)" "1/1/1/0|1/0/0/0|2/0/1/1" "individuales y en bloque se cuentan aparte y no suman a la evidencia"

# --- Interruptor ---
auto() { s "select auto_publish_property('$1',${2:-1})"; }
rec "$N" true 95 >/dev/null
eq "$($P -Atc "select auto_enabled from publication_settings")$(auto "$N")" ff "nace apagada y no publica"
no_enciende() { local m; if m=$(s "select set_auto_publication(true,'op')" 2>&1); then fail "$2"; fi; [[ "$m" == *"$1"* ]] || fail "$2: $m"; ok "$2"; }
no_enciende "piloto" "no se enciende durante el piloto"
$P -c "update apify_extraction_config set pilot_ended_at=now()"
no_enciende "aprendizaje" "ni sin separar antes el aprendizaje"
if s "update publication_settings set auto_enabled=true" >/dev/null 2>&1; then fail "saltarse el interruptor"; fi; ok "el servidor no puede saltarse el interruptor"
$P -c "update publication_settings set learning_separated=true"
no_enciende "2 de 60" "ni sin evidencia suficiente"
for q in "min_sample=30" "min_precision=0.5"; do if $P -c "update publication_settings set $q" >/dev/null 2>&1; then fail "aceptó $q"; fi; done; ok "la base no admite bajar la exigencia a 30 ni a menos de 90 %"
# muestra <n> <veredicto>: n propiedades distintas, recomendadas y evaluadas
muestra() { $P -c "insert into publication_events (property_id,kind,actor,ready,score,rules_version,fingerprint,verdict) select gen_random_uuid(),'evaluacion','op',true,90,1,'f','$2' from generate_series(1,$1)"; }
muestra 28 correcta; no_enciende "30 de 60" "30 aciertos son solo la evaluación inicial"
muestra 26 correcta; muestra 4 incorrecta; no_enciende "93 %" "60 evaluadas con 93 % de acierto tampoco"
muestra 20 correcta; eq "$(s "select set_auto_publication(true,'op')")" t "con piloto cerrado, aprendizaje separado y 95 % en más de 60, sí"
eq "$(auto "$N")" t "la que cumple todo se publica"
eq "$(kinds "$N")" aprobacion_automatica "y consta como automática"
muestra 6 incorrecta; add baja_precision; rec "$(id baja_precision)" true 100 >/dev/null; eq "$(auto "$(id baja_precision)")$($P -Atc "select auto_enabled from publication_settings")" ft "si la precisión baja, deja de publicar aunque siga encendida"
$P -c "delete from publication_events where property_id not in (select id from properties) and verdict='incorrecta' and fingerprint='f'"
$P -c "update apify_extraction_config set pilot_ended_at=null"; eq "$(auto "$(id baja_precision)")" f "igual si vuelve a haber piloto"
$P -c "update apify_extraction_config set pilot_ended_at=now()"; eq "$(auto "$(id baja_precision)")" t "y continúa cuando vuelve a cumplirse"

# --- Cada propiedad se vuelve a comprobar al publicarla ---
add sinrec; eq "$(auto "$(id sinrec)")" f "sin recomendación"
add rev; rec "$(id rev)" false 90 >/dev/null; eq "$(auto "$(id rev)")" f "recomendada para revisión"
add baja; rec "$(id baja)" true 79 >/dev/null; eq "$(auto "$(id baja)")" f "puntuación insuficiente"
for f in recuperada posible_repetida posible_vencida confirmar_vigencia precio_dudoso sin_fotos revertida; do add "f$f" "{$f}"; rec "$(id "f$f")" true 100 >/dev/null; [ "$(auto "$(id "f$f")")" = f ] || fail "publicó $f"; done; ok "ninguna con avisos"
add hist '{}' '{"recovered":true}'; rec "$(id hist)" true 100 >/dev/null; eq "$(auto "$(id hist)")" f "recuperada aunque le falte el aviso"
# Comprobadas DESPUÉS del cambio: las detiene su propia condición, no la huella.
for c in "price=null" "images='{a}'" "posted_at=now()-interval '8 days'" "posted_at=null" "source=null" "possible_duplicate_of='$L'"; do add tmp; I=$(id tmp); $P -c "update properties set $c where id='$I'"; rec "$I" true 100 >/dev/null; [ "$(auto "$I")" = f ] || fail "publicó con $c"; $P -c "delete from properties where id='$I'" -c "delete from fb_scraped_posts where dedup_key='tmp'"; done; ok "ni incompletas, antiguas, ajenas o parecidas"
add fresca; F=$(id fresca); lista() { rec "$F" true 100 >/dev/null; }
lista; $P -c "update properties set price=price+1 where id='$F'"; eq "$(auto "$F")" f "si cambió el precio después de recomendarla, no"
lista; $P -c "update properties set description='Ya rentada' where id='$F'"; eq "$(auto "$F")" f "ni si cambió el texto"
lista; add gemela; eq "$(auto "$F")" f "ni si llegó otra propiedad: puede ser la misma"
lista; $P -c "update properties set whatsapp='6865550101' where title='gemela'"; eq "$(auto "$F")" f "ni si cambió otra del catálogo"
lista; $P -c "update publication_checks set checked_at=now()-interval '16 minutes' where property_id='$F'"; eq "$(auto "$F")" f "ni con una comprobación de hace rato"
lista; eq "$(auto "$F" 2)" f "ni si la app usa otras reglas"
ev "$F" revisar >/dev/null; lista; eq "$(auto "$F")" f "ni si una persona la había señalado"
ev "$F" correcta >/dev/null; lista; eq "$(auto "$F")$(auto "$F")" tf "corregida la opinión, sí, y una sola vez"

# --- Revertir ---
rv() { s "select revert_auto_publication('$1','op@x')"; }
A0=$(acc); eq "$(rv "$L")" f "no revierte lo que aprobó una persona"
eq "$(rv "$N")$(rv "$N")/$(kinds "$N")" "tf/aprobacion_automatica,reversion" "revierte lo automático, una vez"
eq "$(acc)" "$(echo "$A0" | awk -F/ '{print $1"/"$2+1"/"$3"/"$4}')" "y cuenta como error del sistema"
eq "$($P -Atc "select p.needs_review||'/'||p.import_flags::text||'/'||coalesce(s.review,'-') from properties p join fb_scraped_posts s on s.target_id=p.id where p.id='$N'")" "true/{revertida}/-" "vuelve a pendientes, entera y sin constar como aprobada"
eq "$($P -Atc "set role anon; select count(*) from properties where id='$N'")" 0 "y el público deja de verla"
$P -c "update properties set import_flags='{}' where id='$N'"; rec "$N" true 99 >/dev/null; eq "$(auto "$N")" f "no se vuelve a publicar sola"
$P -Atc "$OP; select publish_property('$N','nueva',9000,'z')" >/dev/null; eq "$(kinds "$N")" "aprobacion_automatica,reversion,aprobacion_individual" "una persona sí puede"

# --- Reglas nuevas ---
add regla; G=$(id regla); rec "$G" true 100 1 >/dev/null; rec "$(id rev)" true 90 2 >/dev/null
eq "$(auto "$G" 1)$(auto "$G" 2)" ff "lo recomendado con reglas anteriores ya no vale"
eq "$(acc)" "0/0/0/0" "y la precisión se mide de nuevo desde cero"
no_enciende "0 de 60" "así que hay que volver a comprobarla"
eq "$(rec "$G" true 100 1)" 0 "una app con reglas viejas no pisa a la nueva"
eq "$(s "select set_auto_publication(false,'op')")" f "apagar siempre se puede"

for r in anon authenticated; do for q in "select * from publication_events" "select * from publication_settings" "select * from publication_checks" "select record_recommendations('[]','')" "select catalog_version()" "select * from save_evaluations('[]','x',null)" "select publication_accuracy()" "select import_evaluations('[]','x')" "select set_auto_publication(true,'x')" "select auto_publish_property('$N',1)" "select revert_auto_publication('$N','x')" "select auto_publication_blocker()" "select log_publication_decision()"; do
  if $P -c "set role $r; $q" >/dev/null 2>&1; then fail "$r pudo: $q"; fi; done; ok "$r sin acceso"; done
if s "delete from publication_events" >/dev/null 2>&1; then fail "borró el registro"; fi; ok "el registro no se puede borrar ni desde el servidor"
echo "SQL publicación: todas las pruebas pasaron"
