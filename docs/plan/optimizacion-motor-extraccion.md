# Optimización del motor de extracción: auditoría y plan

## Qué mostraron los datos (8 a 10 de diciembre de 2026)

39 corridas, 700 publicaciones pagadas, 655 únicas. $0.007 por publicación.

| Grupo | Publicaciones | Propiedades | Aprovechamiento | Costo por propiedad | Zonas | Actualidad (mediana) |
|---|---|---|---|---|---|---|
| rentacasaenmexicali | 98 | 46 | 47 % | $0.015 | 38 | 0.8 h |
| 1529634007310057 | 557 | 88 | 16 % | $0.044 | 78 | 1.7 h |

- El segundo grupo publica unas 526 veces al día: leerlo entero costaría unos $110 al mes.
- El mismo máximo para todos gastaba 80 % del crédito en el grupo que rinde un tercio.

## Frecuente o una vez al día

| | Cada hora, 30 por grupo | Un plan diario |
|---|---|---|
| Costo mensual | unos $169 | el tope ($4) |
| Duración de $4 | menos de un día | el ciclo completo |
| Actualidad | 1 a 2 h | hasta 24 h |

Con $4 al mes la frecuencia no compra más propiedades: Apify cobra por publicación. Se eligió el plan diario. Si el presupuesto creciera mucho, convendría reconsiderar dos planes al día para ganar actualidad.

**Simulación de 30 días con $4** (estimación con dos días de datos reales): reparto parejo 179 propiedades, planificador 260 con 2 grupos; 140 contra 235 con 5 grupos.

## Decisiones

- Supabase decide y Apify ejecuta: un solo planificador, sin horarios en Apify.
- Supabase Cron en vez de Vercel Cron: gratis, cada hora y con reintento natural.
- Se reutilizan bloqueo, Vault, checkpoints, cola, deduplicación, Gemini y el lanzador único. No hay un sistema paralelo.
- El cambio de cuenta sigue siendo manual y nada amplía planes ni límites.

## Etapas

| Fase | Contenido | Dónde |
|---|---|---|
| 1 | Presupuesto estricto, recuperaciones revalidadas, respaldo y verificación en seco | PR #69 |
| 2 | Planificador central y reloj | PR del planificador |
| 3 | Motor adaptativo: etapas, prioridades, exploración, saturación | PR del planificador |
| 4 | Reparto del crédito por día y reservas | PR del planificador |
| 5 | Indicadores por grupo y generales | PR del planificador |

## Despliegue

Cada paso se puede revertir por separado (`docs/operacion/respaldo-y-reversion.md`).

1. `supabase/manual/backup_apify_sync.sql`.
2. Migración `20261228120000`, publicar el PR #69 y abrir *Diagnóstico de conexión*, con la extracción en pausa.
3. Migración `20261229120000` y publicar el planificador. Sigue en pausa.
4. *Diagnóstico de conexión*: todo correcto, incluido el reloj.
5. Con autorización del propietario: «Conectar y activar». El primer plan sale en la hora siguiente si ya pasó la hora elegida.
6. A las 24 h y a los 7 días: revisar consumo contra plan y costo por propiedad.

## Qué falta comprobar con Apify real

Crear Task y webhook con un token nuevo, y que respete `maxTotalChargeUsd` guardado en la Task. Las pruebas usan un Apify simulado con el esquema oficial. Se confirma en el paso 5, con una exposición máxima de lo que toca en un día.
