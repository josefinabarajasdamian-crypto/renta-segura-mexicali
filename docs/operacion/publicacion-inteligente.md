# Publicación inteligente

El sistema dice qué borradores publicaría por sí solo y por qué. **Nace en simulación: no publica nada.** No usa Gemini ni Apify; solo lee lo que ya está guardado.

## Cuándo una propiedad está lista

Reglas en `lib/publication/quality.ts`. Un solo motivo basta para que la decida una persona, sin importar la puntuación.

| Aspecto | Puntos | Exige revisión si… |
|---|---|---|
| Precio | 20 | falta, es dudoso, está fuera de $2,000–$80,000 o puede ser por persona o habitación |
| Ubicación | 15 | no hay colonia o fraccionamiento |
| Fotos | 25 | hay menos de 2 distintas, o no tienen huella para comparar |
| Descripción | 15 | tiene menos de 40 caracteres |
| Contacto | 15 | no hay WhatsApp **ni** publicación de Facebook. Facebook solo basta (12 puntos) |
| Antigüedad | 10 | pasó de 7 días o no tiene fecha |

También quedan siempre pendientes: las recuperadas, las que se retiraron antes, las que dicen «próximamente», «ya rentada» o «apartada», y las posibles repetidas. Mínimo para estar lista: 80.

**Repetidas:** se compara con todo el catálogo, incluidas vencidas y otros borradores, con el comparador de siempre. Si otra propiedad vigente de la misma colonia tiene precio parecido y faltan fotos para distinguirlas, decide una persona.

## Cuándo se recomienda

Al terminar cada clasificación (aviso de Apify, reloj o «Procesar pendientes»), después de responder y sin que nadie abra el panel. Si falla, la extracción no se entera. Cada recomendación guarda la versión de reglas y una huella del anuncio; si el catálogo cambia a media evaluación, no se anota y se repite.

## Revisión rápida

Diez tarjetas por tanda, con todas las fotos y tres respuestas a «¿la publicarías tal como está?»: correcta, revisar o incorrecta. Se guardan juntas y se registran una por una. **No publica ni descarta.**

- **A ciegas:** la tarjeta no dice qué recomendó el sistema ni sus motivos; si lo dijera, la opinión no sería independiente. Al guardar se informa en cuántas coincidió.
- **Mitad recomendadas y mitad dudosas**, empezando por las dudosas más cercanas a pasar. Así se ve qué válidas se están quedando fuera y por qué regla. No es una muestra al azar: sirve para corregir reglas, no para estimar un porcentaje general.
- Si el anuncio cambió desde que se mostró, esa evaluación no se guarda y la tarjeta vuelve.

## Evaluación del historial

Para no esperar a que lleguen anuncios nuevos, también se evalúan los ya decididos, sobre una **copia** fuera de Supabase y de Vercel. Los originales no se tocan.

- `lib/publication/history.ts` reconstruye cada anuncio **desde la publicación original**: descripción, contacto, fecha y avisos de ese día. Del borrador solo se aceptan el precio y la colonia que aparecen en ella; las recámaras sin respaldo se tratan como desconocidas. Así, una corrección hecha al aprobar no mejora el resultado.
- Se compara solo con lo que ya había llegado. Si dos parecidos llegaron a la vez, ninguno se recomienda.
- Se evalúan, pero no cuentan en la precisión, los que perdieron sus fotos, los que no tienen huella de fotos y los que tienen un precio o una colonia sin respaldo. **La evaluación humana se conserva siempre**: si después se consigue la huella, el caso empieza a contar sin repetirla.
- Quedan fuera los que ya se habían comentado con el operador diciéndole la recomendación.
- Se cargan con `import_evaluations`, solo por mantenimiento, con origen `historica` o `descartada`. Las históricas cuentan en la precisión, una por propiedad; si la misma tiene una evaluación actual, vale la actual.
- **Descartadas:** publicaciones que no llegaron a borrador. Dicen si el clasificador tira rentas válidas; no entran en la precisión.

## Cómo se mide la precisión

La calcula la base (`publication_accuracy()`), con las reglas vigentes: aciertos ÷ recomendadas evaluadas.

- **Cada propiedad cuenta una vez**, con su última evaluación. Aprobarla o descartarla después no la suma de nuevo.
- «Revisar» o «incorrecta» en una recomendada es un error del sistema. También lo es retirar algo que publicó.
- Las aprobaciones y descartes de siempre se muestran aparte y no cuentan como evidencia: pudieron hacerse viendo la recomendación o en bloque.
- Al cambiar las reglas (`RULES_VERSION`) se empieza de cero.

`publication_events` solo se agrega y no se puede borrar: `recomendacion`, `evaluacion`, `aprobacion_individual`, `aprobacion_bloque`, `aprobacion_automatica`, `aprobacion_sin_origen` (hecha fuera del panel), `descarte` y `reversion`.

## Encender la publicación automática

Siempre la enciende una persona, y la base lo rechaza hasta que se cumpla todo:

1. terminó el piloto de extracción (`pilot_ended_at`);
2. `learning_separated = true`. Hoy el planificador cuenta como aprobada cualquier propiedad publicada; sin separarlo, el sistema aprendería de sus propias decisiones. Lo cambiará la migración que haga esa separación;
3. **60 propiedades distintas** recomendadas y evaluadas, con **95 % o más** de acierto. Las primeras 30 son una evaluación inicial. 60 aciertos sin error permiten afirmar, con 95 % de confianza, que se equivoca en menos de 5 de cada 100; con 30, solo en menos de 10. Nunca garantiza cero errores.

Si después deja de cumplirse algo, por ejemplo baja la precisión, deja de publicar aunque siga encendida.

Encendida, corre en el ciclo de cada hora, con un máximo de 10. En el instante de publicar cada propiedad la base exige: mismas condiciones de arriba, reglas vigentes, comprobación de hace menos de 15 minutos, anuncio idéntico al evaluado, **ninguna propiedad nueva o modificada en todo el catálogo** desde que se buscaron repetidas y que nadie la haya señalado. Si algo no coincide, no publica y se vuelve a evaluar en el ciclo siguiente.

**Revertir:** el panel lista lo que publicó el sistema. Revertir lo quita del sitio y lo devuelve a pendientes sin borrar nada; no se vuelve a publicar solo.

## Límites conocidos

- No mira las imágenes: no detecta una fecha vieja impresa en la foto, un cartel sin fotos reales ni un «próximamente» escrito en la imagen. Un cartel único sí se detiene, por tener menos de 2 fotos.
- Mientras una propiedad no tenga todas sus huellas, con ella solo se comparan datos y texto (ver `huellas-de-fotos.md`).

## Desplegar

1. Respaldo y migración `20270105120000_publication_review.sql`, **antes** del código: el botón «Publicar» usa su función `publish_property`.
2. Publicar el código.

Volver atrás: revertir el código. La migración puede quedarse; sin el código nuevo, sus disparadores solo anotan.
