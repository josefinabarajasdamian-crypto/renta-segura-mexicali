# Aprovechamiento de las publicaciones pagadas

Cada publicación extraída se paga una vez. Este documento explica cómo se evita desperdiciarla.

## Qué se lee

`lib/apify-sync/post-content.ts` lee todos los campos útiles: texto propio, título, precio y ubicación de la ficha de venta, y texto, fotos, precio y fecha de la publicación compartida. El contenido original se conserva completo en `fb_scraped_posts.raw`.

## Qué pasa con cada publicación

| Paso | Resultado |
|---|---|
| Regla sin IA | Se descarta solo lo que no admite duda: sin contenido, artículo, venta, otro país |
| IA | Borrador, solicitud o descarte, con motivo |
| La IA dice que no, pero los datos indican una renta | Bandeja «Descartadas por revisar», con sus fotos ya guardadas |
| Mismo texto que un anuncio **vencido** | Bandeja, con la opción de reactivarlo |
| Falla cinco veces por una causa propia | Bandeja |
| Gemini saturado o sin cuota | Vuelve a la cola sin gastar un intento |

Cada decisión guarda quién decidió, el motivo y la versión de las reglas (`decision`). Al mejorar las reglas se sube `CLASSIFIER_VERSION` y lo descartado con la versión anterior vuelve a ofrecerse para recuperar.

## Repetidas

`lib/apify-sync/duplicates.ts` combina teléfono, precio, zona, recámaras, descripción y huella visual de las fotos.

- **Misma:** hacen falta dos fotos iguales, o la descripción casi idéntica con el teléfono o una foto, sin ningún dato que contradiga. Solo entonces se descarta, y solo si la anterior sigue a la vista.
- **Posible:** se guarda como borrador con aviso y enlace a la anterior.
- El teléfono solo nunca basta: una inmobiliaria anuncia muchas propiedades con el mismo.

## Avisos en los borradores

Posible repetida, posiblemente vencida (más de 30 días), confirmar disponibilidad (más de 7), revisar el precio, sin fotos y recuperada. «Publicar todo» solo publica lo que no trae avisos. Una compartida cuenta su antigüedad desde el anuncio original.

## Recuperar el historial

En *Revisar publicaciones → Descartadas por revisar → Volver a clasificar*. Devuelve a la cola lo descartado en los últimos 30 días que podría ser una renta, hasta 60 por vez. No llama a Apify y nada se publica solo.

**Las fotos de Facebook caducan a los pocos días.** Lo que se recupere después llega sin fotos. Si Gemini está saturado, las de lo que parece una renta se guardan igual mientras espera.

## Gemini

- Unas 14 llamadas por minuto y 400 por día (`GEMINI_DAILY_LIMIT`). El límite gratuito del modelo se consulta en AI Studio.
- Si se satura, la cola entera espera 2, 4, 8… hasta 60 minutos, en cualquier instancia. Si se acaba la cuota diaria, hasta la medianoche del Pacífico.
- Estado: `select * from gemini_state;` y `select * from gemini_usage order by day desc;`

## Estadísticas

Se calculan siempre desde las publicaciones, así que lo recuperado suma al grupo y a la fecha en que se pagó. Lo que está sin decidir no cuenta como fracaso del grupo, y una posible repetida no cuenta como útil hasta aprobarla.

## Despliegue y reversión

1. Respaldo (`supabase/manual/backup_apify_sync.sql`).
2. Migraciones `20261230120000_post_recovery.sql` y `20261230130000_pause_gemini_where.sql`. **Antes** que el código: sin ella el guardado falla. No cambia ninguna publicación.
3. Publicar el código. Nada se reclasifica solo.
4. Recuperar el historial desde el panel cuando se autorice.

Para revertir: *Instant Rollback* en Vercel. La base no se toca: el código anterior funciona con la migración aplicada.

## Borradores anteriores a estas reglas

«Procesar pendientes» compara una vez cada borrador que se importó antes de existir la detección de repetidas (los que no tienen huella de fotos). Solo pone el aviso y el enlace al anuncio parecido: no elimina nada ni toca lo publicado.
