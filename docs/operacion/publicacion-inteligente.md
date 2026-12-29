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

## Quién decidió

`publication_events` solo se agrega y no se puede borrar: `recomendacion`, `aprobacion_individual`, `aprobacion_bloque`, `aprobacion_automatica`, `aprobacion_sin_origen` (hecha fuera del panel), `descarte` y `reversion`.

La **precisión** compara cada decisión con lo que el sistema recomendaba antes de ella, por versión de reglas. Cuenta aparte lo aprobado en bloque, porque no prueba que alguien lo revisara. Con menos de 30 recomendadas y decididas una por una, el panel avisa que la muestra no alcanza.

## Encender la publicación automática

La base lo rechaza hasta que se cumplan las dos condiciones:

1. terminó el piloto de extracción (`pilot_ended_at`);
2. `learning_separated = true`. Hoy el planificador cuenta como aprobada cualquier propiedad publicada; sin separarlo, el sistema aprendería de sus propias decisiones. Lo cambiará la migración que haga esa separación.

Encendida, corre después de vaciar la cola en el ciclo de cada hora, con un máximo de 10 por ciclo. La base vuelve a comprobar cada propiedad en el momento de publicarla. Apagarla surte efecto al instante.

**Revertir:** el panel lista lo que publicó el sistema. Revertir lo quita del sitio y lo devuelve a pendientes sin borrar nada; no se vuelve a publicar solo.

## Límites conocidos

- No mira las imágenes: no detecta una fecha vieja impresa en la foto, un cartel sin fotos reales ni un «próximamente» escrito en la imagen. Un cartel único sí se detiene, por tener menos de 2 fotos.
- 124 propiedades antiguas no tienen huella de fotos; con ellas solo se comparan datos y texto.

## Desplegar

1. Respaldo y migración `20270105120000_publication_review.sql`, **antes** del código: el botón «Publicar» usa su función `publish_property`.
2. Publicar el código.

Volver atrás: revertir el código. La migración puede quedarse; sin el código nuevo, sus disparadores solo anotan.
