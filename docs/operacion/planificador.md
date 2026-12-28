# Planificador central

Una vez al día, después de la hora elegida, Renta Segura decide qué grupos extraer y cuántas publicaciones pedir a cada uno, con lo que queda del ciclo. Los horarios de Apify quedan apagados; si alguien enciende uno, se apaga antes de gastar.

## Cómo corre

1. **Reloj:** Supabase Cron, cada hora al minuto 7 (`fire_extraction_tick`). Solo llama a la app si falta el plan de hoy, quedó a medias o hay publicaciones pagadas sin clasificar. Vercel Cron en el plan gratuito solo permite una llamada diaria, sin hora exacta ni reintento.
2. **Pase:** cada llamada lleva uno nuevo, de un solo uso y 10 minutos de vida. La base guarda solo su huella. No hay claves que configurar.
3. **Plan:** uno por fecha local (`extraction_plans`), con su presupuesto y el motivo de cada decisión.
4. **Lotes:** el Actor usa un máximo y una ventana por corrida, así que los grupos que coinciden van juntos. Corre un lote a la vez; al terminar, su webhook lanza el siguiente. Si el aviso se pierde, continúa a los 90 minutos.

Un lote se registra antes de pagarlo y la base impide registrarlo dos veces. Si el proceso muere justo ahí, ese lote se pierde: nunca se paga doble.

## Cómo reparte

- **Presupuesto del día** = lo que queda (tope o límite de Apify, el menor, menos lo comprometido) × 0.95 ÷ días que faltan. Si se gastó de más, los días siguientes bajan solos.
- **Exploración, 15 %:** grupos con menos de 30 publicaciones únicas.
- **Recuperación, 10 %:** huecos de hasta 2 días en grupos que rinden.
- **El resto:** al grupo donde la siguiente publicación tiene más probabilidad de ser una propiedad útil. Cuenta el rendimiento de 30 días, la prioridad, los días sin visitarlo y cuánto publica. Lo que sobra de las reservas también va aquí.
- Tope de 200 publicaciones al día aunque sobre crédito.

| Estado | Significa | Qué hace |
|---|---|---|
| En prueba | Menos de 30 publicaciones únicas | Muestra pequeña |
| Rinde | Aporta propiedades | Compite por el presupuesto |
| Aporta poco | Menos de 5 % útil en 60 o más | Una prueba por semana |
| Repite a otro | Más de 40 % ya venía de otro grupo | Una prueba por semana |

«Publica más de lo que cabe» avisa que del grupo solo se toma una muestra: es lo previsto con un presupuesto fijo, no un error.

## Indicadores

*Propiedad útil* = guardada y que sigue en el catálogo. Por grupo y en total, 30 días: extraídas, únicas, repetidas, útiles, costo por propiedad, aprovechamiento, zonas, horas entre la publicación y su llegada, y última extracción (`fb_group_performance`).

## Ajustes

En el panel: hora, prioridad, máximo por grupo y pausa. Solo en `apify_extraction_config`: `exploration_share`, `recovery_share` y `overhead_usd_per_post` (costo propio de clasificar y guardar cada publicación; 0 en los planes gratuitos de Gemini y Supabase).

## Límites conocidos

- Los estados se calculan con pocos días de historia; se afinan solos.
- El consumo que informa Apify puede tardar minutos. Lo acota el plan: la suma de sus lotes ya cabía al empezar.
- Con la extracción en pausa el reloj tampoco clasifica pendientes: usar «Procesar pendientes».
