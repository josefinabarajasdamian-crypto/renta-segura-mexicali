#!/usr/bin/env bash
# Huellas de fotos en un Postgres local AISLADO (nunca Supabase real).
# Uso: PGHOST=/tmp PGPORT=54329 PGUSER=postgres bash tests/sql/run_photos_tests.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
DB=photos_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
P="psql -q -v ON_ERROR_STOP=1 -d $DB"; M=supabase/migrations; NEW=$M/20270106120000_photo_fingerprints.sql
{ $P -f tests/sql/supabase_env.sql; $P -f supabase/schema.sql; $P -f $M/20261128000000_apify_incremental_sync.sql; $P -f tests/sql/vault_env.sql; for f in 20261227120000_apify_accounts 20261228120000_apify_provisioning 20261229120000_extraction_planner 20261230120000_post_recovery 20261230130000_pause_gemini_where 20261231120000_pilot_metrics 20261231130000_pilot_window; do $P -f $M/$f.sql; done; } 2>/dev/null
if $P -f $NEW >/dev/null 2>&1; then echo "FAIL debía exigir la anterior"; exit 1; fi
$P -f $M/20270105120000_publication_review.sql 2>/dev/null
ok() { echo "ok - $1"; }
fail() { echo "FAIL $1"; exit 1; }
eq() { [ "$1" = "$2" ] || fail "$3 (esperado '$2', obtenido '$1')"; ok "$3"; }
s() { $P -Atc "set role service_role; $1"; }
q() { $P -Atc "$1"; }
U=https://x.supabase.co/storage/v1/object/public/property-images
A=0f0f0f0f0f0f0f0f; A2=0f0f0f0f0f0f0f00; B=ff00ff00ff00ff00; C=123456789abcdef0 # A2 difiere de A en 4 bits
# add <título> <fotos> [origen] [borrador] [huellas]
add() { $P -c "insert into properties (title, zone, location, source, needs_review, images${5:+, image_phashes}) values ('$1','z','Mexicali',${3:-null},${4:-false},'$2'${5:+, '$5'})"; }
st() { q "select photos_state||'/'||coalesce(image_phashes,'{}')::text from properties where title='$1'"; }
$P -c "insert into apify_extraction_config (actor_id,input,cron,timezone,app_url) values ('a','{\"resultsLimit\":9,\"onlyPostsNewerThan\":\"1 day\"}','0 0 * * *','America/Tijuana','https://app.test')" 2>/dev/null
add ya "{$U/1.jpg,$U/2.jpg}" "'apify_facebook'" false "{$A,$B}"; add dispar "{$U/3.jpg,$U/4.jpg}" "'apify_facebook'" false "{$A}"; add nunca "{$U/5.jpg}" "'apify_facebook'"; add sinfotos "{}"
VIEW="select md5(pg_get_viewdef('fb_post_outcomes'::regclass)||pg_get_functiondef('fb_group_performance(int)'::regprocedure)||pg_get_functiondef('fire_extraction_tick()'::regprocedure)||pg_get_functiondef('extraction_tick_reason()'::regprocedure)||(select string_agg(c::text,'') from apify_extraction_config c))"
ROWS="select md5(string_agg((to_jsonb(p)-'photos_state')::text,'' order by id)) from properties p"
B1=$(q "$VIEW"); B2=$(q "$ROWS"); for _ in 1 2; do $P -f $NEW 2>/dev/null; done; ok "migración aplicada dos veces"
eq "$(q "$VIEW")$(q "$ROWS")" "$B1$B2" "ni el planificador ni los datos de las propiedades cambian"
# --- En espera: nada cambia para el piloto ---
eq "$(s "select count(*) from claim_image_fingerprints(50)")" 3 "las antiguas quedan en cola desde el primer día"
s "select save_image_fingerprints('[{\"url\":\"$U/5.jpg\",\"hash\":\"$C\"}]')" >/dev/null
eq "$(q "$VIEW")$(q "$ROWS")" "$B1$B2" "calcular huellas no modifica ni una propiedad"
eq "$(s "select count(*) from similar_photo_properties('{$A}')")" 0 "ni cambia cómo se buscan repetidas"
add espera "{$U/1.jpg,$U/60.jpg}" "'apify_facebook'" true "{$A,$C}"; add espera2 "{$U/61.jpg}" "'captura_facebook'"
eq "$(st espera)|$(st espera2)" "lista/{$A,$C}|lista/{}" "lo nuevo se guarda igual que antes"
eq "$(q "select count(*) from image_fingerprints where url in ('$U/60.jpg','$U/61.jpg') and status='pendiente'")" 2 "pero sus fotos sí entran en cola"
$P -c "update properties set image_phashes='{$B}' where title='nunca'"; eq "$(st nunca)" "lista/{$B}" "y el código de siempre puede escribir las suyas"
if s "select release_photo_rules()" >/dev/null 2>&1; then fail "el servidor pudo activarlas"; fi; ok "ni el servidor puede terminar la espera"
$P -c "delete from properties where title like 'espera%'" -c "delete from image_fingerprints where url in ('$U/5.jpg','$U/60.jpg','$U/61.jpg')" -c "insert into image_fingerprints (url) values ('$U/5.jpg')" -c "update image_fingerprints set attempts=0, next_attempt_at=now()"
q "select release_photo_rules()" >/dev/null; $P -f $NEW 2>/dev/null; eq "$(q "select photo_rules_enabled()")" t "activadas, volver a aplicar la migración no las apaga"
eq "$(st ya)" "lista/{$A,$B}" "conserva las huellas que ya existían"
eq "$(st dispar)|$(st nunca)|$(st sinfotos)" "pendiente/{}|pendiente/{}|lista/{}" "sin huella, o sin saber de qué foto era, queda en cola"

# --- Tomar trabajo ---
eq "$(s "select count(*) from claim_image_fingerprints(2)")$(s "select count(*) from claim_image_fingerprints(50)")$(s "select count(*) from claim_image_fingerprints(50)")" 210 "cada foto se entrega una vez"
eq "$(q "select string_agg(distinct (next_attempt_at > now()+interval '4 minutes' and next_attempt_at < now()+interval '6 minutes')::text,',') from image_fingerprints where status='pendiente'")" true "y ya tiene programado su reintento"
sv() { s "select save_image_fingerprints('$1')"; }
eq "$(sv "[{\"url\":\"$U/5.jpg\",\"error\":\"caída\"}]")$(st nunca)" "0pendiente/{}" "una foto que falla sigue pendiente"
$P -c "update image_fingerprints set next_attempt_at=now()-interval '1 second' where url='$U/5.jpg'"
eq "$(s "select claim_image_fingerprints(9)")" "$U/5.jpg" "vuelve sola cuando le toca"
eq "$(q "select attempts||'/'||(next_attempt_at > now()+interval '9 minutes') from image_fingerprints where url='$U/5.jpg'")" "2/true" "y cada vez espera más"
$P -c "update image_fingerprints set attempts=500, next_attempt_at=now()-interval '1 second' where url='$U/5.jpg'"; s "select claim_image_fingerprints(9)" >/dev/null
eq "$(q "select next_attempt_at <= now()+interval '1 day' from image_fingerprints where url='$U/5.jpg'")" t "nunca más de un día"
eq "$(sv "[{\"url\":\"$U/5.jpg\",\"hash\":\"$C\"},{\"url\":\"$U/3.jpg\",\"hash\":\"$C\"}]")$(st nunca)|$(st dispar)" "2por_comparar/{$C}|pendiente/{$C}" "completa: por comparar; incompleta: sigue pendiente"
sv "[{\"url\":\"$U/4.jpg\",\"plain\":true}]" >/dev/null; eq "$(st dispar)" "por_comparar/{$C}" "una foto lisa no deja a la propiedad esperando"
eq "$(sv "[{\"url\":\"$U/5.jpg\",\"hash\":\"$A\"}]")$(st nunca)" "0por_comparar/{$C}" "una huella calculada no se reescribe"
eq "$(sv "[{\"url\":\"https://ajeno.test/x.jpg\",\"hash\":\"$A\"}]")" 0 "no registra fotos de otro sitio"

# --- Entradas ---
AUTH="set role authenticated; set request.jwt.claims='{\"sub\":\"00000000-0000-0000-0000-000000000001\",\"email\":\"a@b.c\"}'"
$P -c "insert into auth.users (id,email) values ('00000000-0000-0000-0000-000000000001','a@b.c') on conflict do nothing"
$P -c "$AUTH; insert into properties (title,zone,location,source,user_id,images,image_phashes,photos_state) values ('manual','z','Mexicali','captura_facebook','00000000-0000-0000-0000-000000000001','{$U/1.jpg,$U/9.jpg,/images/demo.png,https://ajeno.test/y.jpg}','{$C,$C}','lista')" >/dev/null
eq "$(st manual)" "pendiente/{$A}" "registro manual: aprovecha la huella conocida, pide la nueva e ignora lo que mandó el navegador"
eq "$(q "select count(*) from image_fingerprints where url like '%ajeno%' or url like '/images%'")" 0 "y no encola direcciones ajenas"
sv "[{\"url\":\"$U/9.jpg\",\"hash\":\"$B\"}]" >/dev/null; eq "$(st manual)" "por_comparar/{$A,$B}" "al completarse, se compara"
sv "[{\"url\":\"$U/20.jpg\",\"hash\":\"$A2\"},{\"url\":\"$U/21.jpg\",\"hash\":\"$C\"}]" >/dev/null; add importada "{$U/20.jpg,$U/21.jpg}" "'apify_facebook'" true
eq "$(st importada)" "lista/{$A2,$C}" "importada o recuperada: nace completa y ya comparada"
fin() { s "select finish_photo_check((select id from properties where title='$1'),'$2',$( [ -n "${3:-}" ] && echo "(select id from properties where title='$3')" || echo null ))"; }

# --- Cambios de fotos ---
$P -c "update properties set images='{$U/21.jpg,$U/30.jpg}' where title='importada'"
eq "$(st importada)/$(q "select status from image_fingerprints where url='$U/21.jpg'")" "pendiente/{$C}/lista" "al sustituir una foto conserva la otra y pide solo la nueva"
eq "$(s "select claim_image_fingerprints(9)")" "$U/30.jpg" "solo la nueva entra en cola"
sv "[{\"url\":\"$U/30.jpg\",\"hash\":\"$B\"}]" >/dev/null; $P -c "update properties set images='{$U/30.jpg,$U/21.jpg}' where title='importada'"; eq "$(st importada)" "por_comparar/{$B,$C}" "reordenar no recalcula, pero vuelve a comparar"
$P -c "update properties set price=1, zone='otra' where title='importada'"; eq "$(st importada)" "por_comparar/{$B,$C}" "cambiar otros datos no toca las fotos"
$P -c "update properties set photos_state='lista', image_phashes='{}' where title='importada'"; eq "$(st importada)" "por_comparar/{$B,$C}" "nadie puede declararla comparada ni borrar sus huellas a mano"
add temporal "{$U/40.jpg}"; $P -c "delete from properties where title='temporal'"; eq "$(s "select count(*) from claim_image_fingerprints(9)")" 0 "no se procesan fotos que ya nadie usa"

# --- Repetidas en todo el catálogo ---
sim() { s "select coalesce(string_agg(p.title,',' order by p.title),'') from similar_photo_properties('$1',${2:-null},${3:-null}) i join properties p on p.id=i"; }
eq "$(sim "{$A2}")" "manual,ya" "encuentra fotos parecidas aunque la huella no sea idéntica"
eq "$(sim "{$A2}" "(select id from properties where title='ya')")" manual "sin compararse consigo misma"
eq "$(sim "{$A}" null "now()-interval '1 day'")" "" "ni con las que llegaron después"
eq "$(fin importada "{$A}")$(st importada)" "fpor_comparar/{$B,$C}" "si sus fotos cambiaron durante la comparación, no vale"
eq "$(fin importada "{$B,$C}" ya)$(q "select photos_state||'/'||import_flags::text||'/'||(possible_duplicate_of is not null)||'/'||needs_review from properties where title='importada'")" "tlista/{posible_repetida}/true/true" "un borrador recibe el aviso y sigue pendiente"
eq "$(fin manual "{$A,$B}" ya)$(q "select photos_state||'/'||coalesce(import_flags,'{}')::text||'/'||(possible_duplicate_of is not null)||'/'||needs_review from properties where title='manual'")" "tlista/{}/true/false" "a una publicada solo se le anota la coincidencia"
eq "$(fin manual "{$A,$B}")" f "ya comparada, no se repite"
$P -c "update properties set images='{$U/9.jpg}' where title='manual'"; eq "$(st manual)" "por_comparar/{$B}" "si cambian las fotos de una ya comparada, se compara otra vez"
fin manual "{$B}" >/dev/null
eq "$(q "select count(*) from properties where title in ('ya','dispar','nunca','sinfotos','manual','importada')")" 6 "no se borró ninguna"

# --- Reloj ---
eq "$(q "select photo_work_waiting()")" t "hay trabajo: dos por comparar"
fin nunca "{$C}" >/dev/null; fin dispar "{$C}" >/dev/null; eq "$(q "select photo_work_waiting()")$(q "select fire_photo_tick()")" ff "sin pendientes no llama a nadie"
$P -c "create schema net; create table net.sent (url text, body jsonb); create function net.http_post(url text, body jsonb, headers jsonb, timeout_milliseconds int) returns bigint language sql as 'insert into net.sent values (url, body); select 1::bigint'"
add otra "{$U/50.jpg}"; eq "$(q "select fire_photo_tick()")$(q "select url from net.sent")" "thttps://app.test/api/cron/photos" "con pendientes llama a su propia ruta"
T=$(q "select body->>'token' from net.sent"); eq "$(s "select consume_extraction_tick('$T')")$(s "select coalesce(consume_extraction_tick('$T'),'-')")" "fotos-" "con un pase de un solo uso, que no sirve para extraer"
for r in anon authenticated; do for x in "select * from image_fingerprints" "select claim_image_fingerprints(1)" "select save_image_fingerprints('[]')" "select similar_photo_properties('{}')" "select finish_photo_check(gen_random_uuid(),'{}')" "select fire_photo_tick()" "select photo_work_waiting()" "select release_photo_rules()" "select photo_rules_enabled()"; do
  if $P -c "set role $r; $x" >/dev/null 2>&1; then fail "$r pudo: $x"; fi; done; ok "$r sin acceso"; done
if s "update image_fingerprints set hash=null" >/dev/null 2>&1; then fail "escritura directa"; fi; ok "ni el servidor escribe el registro sin pasar por sus funciones"
echo "SQL fotos: todas las pruebas pasaron"
