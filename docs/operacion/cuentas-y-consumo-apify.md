# Cuentas de Apify, pausa y control de consumo

Con las variables nuevas vacías, el sistema se comporta como antes: cuenta principal, sin tope y sin corte automático.

## Qué controla cada cosa

| Necesidad | Dónde | Efecto |
|---|---|---|
| Pausar o reactivar | Panel → Supervisión de extracciones | Cambia solo `isEnabled` del Schedule |
| Frecuencia (1, 2, 4, 6, 8, 12 o 24 h) | Mismo panel | Cambia el cron y la ventana de la Task. No activa ni pausa |
| Publicaciones por grupo en cada corrida | Mismo panel | Cambia `resultsLimit` de la Task |
| Tope por ciclo de facturación | `APIFY_MONTHLY_BUDGET_USD` | Al llegar, la app no lanza corridas ni permite reactivar |
| Corte automático | `APIFY_BUDGET_AUTOPAUSE=1` | Al llegar al tope, pausa el Schedule |
| Frenar los lanzamientos de la app | `APIFY_LAUNCHES_DISABLED=1` | Sin corridas manuales ni de recuperación. **No** detiene el Schedule |
| Cuenta activa | `APIFY_ACTIVE_PROFILE` | `principal` o `alterna` |

- El corte se evalúa al terminar cada corrida, así que el consumo puede pasar del tope por la corrida en curso. Conviene poner un tope menor al crédito (por ejemplo, 4 con un crédito de 5).
- El corte nunca reactiva el Schedule. Al renovarse el ciclo hay que reactivarlo en el panel.
- Con un tope definido, si Apify no informa el consumo, la app no lanza corridas.
- "Procesar pendientes" sigue funcionando en todos los casos: no gasta crédito de Apify.
- Las vistas previas no pueden modificar Apify, porque comparten la cuenta con producción.
- Con más horas entre corridas, cada una trae más publicaciones. Si un grupo llega al máximo, trae solo las más recientes y el panel avisa de un hueco. Con un máximo bajo para ahorrar, ese aviso es esperado.
- Apify cobra por publicación (unos $0.007 en diciembre de 2026). El costo del panel es un máximo: grupos × publicaciones × corridas. Con 2 grupos, 9 publicaciones y una corrida al día son unos $3.80 al mes.

## Cuenta alterna

> Los términos de Apify (4.3) no permiten crear ni usar varias cuentas personales sin su autorización. Por eso el perfil `alterna` se rechaza mientras `APIFY_ALT_AUTHORIZATION_REF` esté vacía. Escribe ahí la referencia de la respuesta de Apify (por ejemplo, el número de ticket). El sistema no puede verificarla: quien la escribe responde por ella.

No hay cambio automático de cuenta, ni por error ni por crédito agotado.

### Preparar la cuenta (con la autorización en mano)

1. En la cuenta nueva, crear la Task con el mismo actor y el mismo input que la original (grupos, `viewOption: CHRONOLOGICAL`, `resultsLimit`).
2. Crear el webhook hacia `/api/webhooks/apify`, con los eventos `SUCCEEDED`, `FAILED`, `TIMED_OUT` y `ABORTED`, y la cabecera `x-apify-secret` con un secreto **distinto** al original.
3. Crear el Schedule de la Task, **desactivado**.
4. En Vercel, cargar `APIFY_ALT_TOKEN`, `APIFY_ALT_TASK_ID`, `APIFY_ALT_WEBHOOK_SECRET` y `APIFY_ALT_AUTHORIZATION_REF`. No tocar `APIFY_TOKEN`, `APIFY_TASK_ID` ni `APIFY_WEBHOOK_SECRET`.

### Cambiar de cuenta

1. En el panel, **pausar** la extracción de la cuenta activa.
2. Esperar a que no haya corridas "En curso". El webhook solo acepta la cuenta activa: una corrida que termine después del cambio no se ingiere.
3. En Vercel, `APIFY_ACTIVE_PROFILE=alterna` y volver a desplegar.
4. En el panel, comprobar la cuenta y el consumo. Después, elegir la frecuencia y reactivar.

### Volver a la original

Los mismos pasos con `APIFY_ACTIVE_PROFILE=principal`. Sus variables, Task, Schedule y webhook siguen intactos. La cola, los puntos de control y el historial están en Supabase y no dependen de la cuenta.

El historial de corridas no guarda de qué cuenta vino cada una. El consumo que muestra el panel es siempre el de la cuenta activa.
