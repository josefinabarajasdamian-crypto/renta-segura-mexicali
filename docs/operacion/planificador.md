# Planificador central

Una vez al día, después de la hora elegida, Renta Segura decide qué grupos extraer y cuántas publicaciones pedir a cada uno, con lo que queda del ciclo. Los horarios de Apify quedan apagados; si alguien enciende uno, se apaga antes de gastar.

## En pausa no se gasta

Extraer solo empieza con «Conectar y activar». Abrir el panel, sincronizar, diagnosticar, cambiar grupos o cuentas y recibir avisos de Apify nunca lo enciende.

- Si al sincronizar hay un horario encendido en Apify, se apaga y el plan **no** se enciende a cambio.
- *Pausar* vale al instante, aunque haya otra operación en curso o Apify no responda.
- Barrera en la base (`import_requests_guard_paused`): en pausa rechaza registrar cualquier lanzamiento automático, y nada se paga sin registrarse antes.
- Una extracción manual en pausa pide confirmación con su costo máximo.

## Cómo corre

1. **Reloj:** Supabase Cron, cada hora al minuto 7 (`fire_extraction_tick`). Solo llama a la app si falta el plan de hoy, está a medias o hay publicaciones pagadas sin clasificar. Vercel Cron en el plan gratuito solo permite una llamada diaria, sin hora exacta ni reintento.
2. **Pase:** cada llamada lleva uno nuevo, de un solo uso y 10 minutos de vida. La base guarda solo su huella. No hay claves que configurar.
3. **Plan:** uno por fecha local (`extraction_plans`), con su máximo de publicaciones y el motivo de cada decisión.
4. **Lotes:** el Actor usa un máximo y una ventana por corrida, así que los grupos que coinciden van juntos. Corre un lote a la vez; al terminar, su webhook pide el siguiente. **Antes de cada lote se decide otra vez** con los grupos, estados, máximos, prioridades y saldo de ese momento: un cambio hecho en el panel vale para el siguiente lote. Lo ya pedido hoy no se repite y el máximo del día solo puede bajar. Si el aviso se pierde, continúa a los 90 minutos.

Un lote se registra antes de pagarlo y la base impide registrarlo dos veces. Si el proceso muere justo ahí, ese lote se pierde: nunca se paga doble.

## Reservas de crédito

Cada corrida reserva su costo máximo antes de pagarse. La reserva se libera cuando se cumple todo esto:

1. la corrida terminó y Apify informa su costo;
2. ese costo no cambió entre dos lecturas separadas por 10 minutos o más;
3. el consumo mensual de la cuenta ya lo incluye: cubre la suma de todas las corridas del ciclo más lo que ya había de otros usos.

Ni terminar ni esperar horas la libera. Mientras tanto ese dinero no se puede volver a gastar; si hace falta para el siguiente lote, el plan espera. El panel lo muestra como «Reservado, por confirmar».

El límite es el menor entre tu tope, el máximo de Apify y el **crédito incluido en el plan**. Si algo no se puede leer, no se gasta.

## Cómo reparte

- **Presupuesto del día** = lo que queda (el menor de los límites, menos lo consumido y lo reservado) × 0.95 ÷ días que faltan. Si se gastó de más, los días siguientes bajan solos.
- **Exploración, 15 %:** grupos con menos de 30 publicaciones únicas.
- **Recuperación, 10 %:** huecos de hasta 2 días en grupos que rinden.
- **El resto:** al grupo donde la siguiente publicación tiene más probabilidad de ser una propiedad útil. Cuenta el rendimiento de 90 días, donde lo reciente pesa más (la mitad cada 14 días), la prioridad, los días sin visitarlo y cuánto publica. Lo que sobra de las reservas también va aquí.
- Tope de 200 publicaciones al día aunque sobre crédito.

| Estado | Significa | Qué hace |
|---|---|---|
| En prueba | Menos de 30 publicaciones únicas | Muestra pequeña |
| Rinde | Aporta propiedades | Compite por el presupuesto |
| Aporta poco | Menos de 5 % útil en 60 o más | Una prueba por semana |
| Repite a otro | Más de 40 % ya venía de otro grupo | Una prueba por semana |

**Rotación semanal:** ningún grupo conocido pasa más de una semana sin muestra. Primero van los que rinden; de los que aportan poco o repiten a otro, uno por día y solo si el presupuesto del día alcanza para al menos dos muestras. Más pruebas de esos grupos, solo con lo que los demás ya no aprovechan.

**Proyección del ciclo** (`projection.ts`): repite el reparto día por día con un solo saldo para todos los grupos. Por eso la suma siempre cabe en lo que queda; sumar los máximos de escenarios distintos no es válido.

«Publica más de lo que cabe» avisa que del grupo solo se toma una muestra: es lo previsto con un presupuesto fijo, no un error.

## Indicadores

Todo sale de `fb_post_outcomes`, una fila por publicación pagada con su desenlace:

| Desenlace | Qué es | ¿Útil? | ¿Enseña al planificador? |
|---|---|---|---|
| aprobada | La publicó el operador (aunque después se elimine) | sí | sí, entera |
| potencial | Borrador nuevo sin avisos | sí | en la proporción que se suele aprobar |
| recuperada | Del historial, por revisar | no | no, hasta aprobarla |
| en_duda | Posible repetida o anuncio viejo, por revisar | no | no, hasta decidir |
| repetida, no_sirve, solicitud | | no | sí, en contra |
| descartada | El operador la eliminó sin publicar | no | sí, en contra; salvo si venía del historial |
| sin_decidir | En cola o en la bandeja | no | no |

- *Recién publicada al llegar* (`brand_new`): aprobada o potencial, que no salió del historial y tenía menos de 3 días cuando se extrajo.
- Lo repetido que se vuelve a pagar resta en el aprendizaje.
- Aprobar o descartar queda registrado en la publicación (`review`, `reviewed_at`) mediante un disparador en `properties`.

## Resultados por día

En el panel, «Resultados de los últimos 7 días» (`GET /api/apify/results?days=7`). Une tres fuentes que ya existían:

- `extraction_plans`: qué se decidió y por qué. Cada grupo conserva el motivo con que se pidió.
- `extraction_run_results(días)`: por corrida y grupo, extraídas, nuevas, repetidas, repetidas de otro grupo, aprobadas, potenciales, en duda, descartadas, horas hasta llegar y costo.
- `extraction_ticks.result`: qué respondió el planificador en cada llamada (30 días). Explica también los días sin extracción.

Los resultados cambian conforme se revisan los borradores: la corrida se mide por lo que acabó dando.

## Piloto

`apify_extraction_config.pilot_from` y `pilot_until` registran el periodo de prueba. Pasado el último día, Supabase Cron pausa la extracción sola (`end_extraction_pilot`) y anota `pilot_ended_at`. Reanudar es una decisión del operador.

Primer piloto: del 29 de diciembre de 2026 al 4 de enero de 2027, dos grupos con prioridad normal, $4 por ciclo, plan a las 7:00 a.m. de Mexicali.

## Probar el reloj

*Diagnóstico de conexión* hace una prueba real: Supabase Cron ejecuta un trabajo de una sola vez, llama a la app por la red y la app confirma en la base. Tarda hasta minuto y medio, funciona en pausa y no consulta Apify: el pase de prueba no permite otra cosa.

## Ajustes

En el panel: hora, prioridad, máximo por grupo y pausa. Solo en `apify_extraction_config`: `exploration_share`, `recovery_share` y `overhead_usd_per_post` (costo propio de clasificar y guardar cada publicación; 0 en los planes gratuitos de Gemini y Supabase).

## Límites conocidos

- Los estados se calculan con pocos días de historia; se afinan solos.
- Mientras un cargo no se concilia puede contarse dos veces (en el consumo y en la reserva). Es a propósito: a lo sumo se extrae menos.
- Con la extracción en pausa el reloj tampoco clasifica pendientes: usar «Procesar pendientes».
