# Huellas de fotos

Cada foto guardada tiene **una** huella visual (`readFingerprint`, dHash de 64 bits) en `image_fingerprints`. Las propiedades la reciben de ahí: `image_phashes` y `photos_state` los calcula la base y nadie más los escribe. No usa Apify ni Gemini.

## Cuándo se calcula

| Entrada | Cómo |
|---|---|
| Importada de Facebook | Al subir sus fotos, con la imagen ya en memoria |
| Recuperada del historial | Igual; si se apartaron antes, usa la huella de entonces |
| Registrada a mano | La base la pone en cola al guardarse |
| Fotos agregadas o sustituidas | La base pone en cola solo las nuevas; las demás conservan la suya |

Una vía de entrada futura queda cubierta sin hacer nada: el disparador está en `properties`. Hoy la app no tiene una pantalla para cambiar fotos; si se agrega, funcionará igual.

La cola la vacía un reloj propio (`renta-segura-huellas`, cada 5 minutos, aparte del de extracción). Sin pendientes no llama a nadie. Solo descarga fotos del almacén del proyecto.

## Si una foto falla

Queda `pendiente` con el motivo en `last_error` y vuelve sola a los 5 minutos, 10, 20… hasta una vez al día. Las demás fotos y propiedades siguen. Mientras le falte una huella, la propiedad no se recomienda para publicar («Sus fotos no tienen huella para comparar»). Una foto lisa no cuenta como fallo.

## Repetidas

Al completarse las huellas se buscan parecidas en **todo** el catálogo (`similar_photo_properties`, hasta 5 bits de diferencia) y las juzga el comparador de siempre, contra las que llegaron antes. Además, la recomendación de publicación compara todo otra vez.

- Borrador con coincidencia: recibe el aviso «Posible repetida» y espera a una persona.
- Ya publicada, incluidas las registradas a mano: solo se anota `possible_duplicate_of`. No se oculta ni se borra.

## Desplegar

1. Respaldo, `20270105120000_publication_review.sql` y después `20270106120000_photo_fingerprints.sql`.
2. Publicar el código enseguida: hasta entonces, lo importado tampoco pierde nada, pero sus huellas esperan en cola.

Al aplicarla conserva las huellas existentes y pone en cola las que faltan (459 fotos de 124 propiedades el 30 de diciembre). Después pueden aparecer avisos nuevos de repetidas en borradores; el planificador los cuenta como «en duda», igual que hoy. Por eso conviene hacerlo al terminar el piloto.

Volver atrás: revertir el código y `select cron.unschedule('renta-segura-huellas')`.
