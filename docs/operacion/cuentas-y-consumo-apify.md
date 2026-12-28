# Centro de control de la extracción

Renta Segura guarda en Supabase qué se extrae y decide cuándo y cuánto (`planificador.md`); Apify solo lo ejecuta. Todo se administra en **Panel → Revisar importados → Supervisión de extracciones**. No hace falta entrar a Apify ni a Vercel.

## Puesta en marcha

1. Aplicar en Supabase, en orden, `20261227120000_apify_accounts.sql`, `20261228120000_apify_provisioning.sql` y `20261229120000_extraction_planner.sql`. Son idempotentes y aditivas: el código anterior sigue funcionando con ellas aplicadas.
2. Desplegar.
3. Abrir el panel. La primera vez toma la configuración de la Task en uso, la valida contra el esquema del Actor y guarda un respaldo en `apify_extraction_config.initial_state`. Después lleva a esa Task los enlaces en su forma corta y el tope de costo por corrida.

Si se despliega sin alguna migración, el panel avisa cuál falta y no se lanza el plan diario.

## Conectar una cuenta

> Los términos de Apify (4.3) no permiten crear ni usar varias cuentas personales sin su autorización. Hay que confirmar que se tiene; quedan el correo y la fecha. El sistema no puede verificarla: responde quien confirma.

Se pega el token, se confirma la autorización y se pulsa **Conectar y activar**. El sistema:

1. obtiene la identidad y el nombre, y cifra el token en Vault;
2. comprueba que el Actor esté disponible, use permisos limitados y acepte la configuración (esquema publicado y validador de Apify);
3. crea la Task y el webhook, y los verifica leyéndolos. No crea horarios en Apify;
4. revisa el presupuesto;
5. pausa la cuenta anterior, confirma en Apify que quedó en pausa, cambia y enciende el plan diario.

| Situación | Qué pasa |
|---|---|
| Se interrumpe a la mitad | Al abrir el panel se retoma la preparación (hasta 5 intentos), sin duplicar. Activar siempre lo decide el operador |
| Se pega otra vez el mismo token | Continúa la misma cuenta |
| Falla antes del cambio | La cuenta activa sigue igual |
| No se puede confirmar el estado de la anterior | **No se cambia.** Si su token venció, se guarda uno vigente en Editar |
| Falla el encendido | Ninguna cuenta queda gastando; se reintenta |

El token debe poder leer Schedules y crear Tasks y webhooks: el personal por defecto puede.

## Grupos de Facebook

Pertenecen al proyecto (`fb_groups`), no a una cuenta. `group_key` es la misma clave de los checkpoints y de la cola.

- **Agregar:** pegar el enlace. No sube el gasto: comparte el presupuesto, empezando con una muestra. Los enlaces cortos `/share/…` no sirven: hay que abrirlos y copiar la dirección.
- **Pausar, reactivar, eliminar, nombre, prioridad y máximo:** se llevan solos a la cuenta activa. Las demás los reciben al activarse.
- **Eliminar** conserva publicaciones, historial y deduplicación.
- **Reactivar** tras más de un día empieza de cero: no intenta recuperar (ni pagar) el hueco.
- **Máximo propio:** tope de publicaciones por corrida para ese grupo. En automático lo decide el planificador.
- **Sin grupos activos** la extracción se pausa.
- Si Apify no responde, el cambio queda guardado y se reintenta al abrir el panel.
- El detalle por corrida de cada grupo empieza con la primera extracción posterior a esta versión.

## Presupuesto

| Control | Cuándo actúa |
|---|---|
| Bloqueo, sin poder confirmar | Tope alcanzado; consumo que no se puede verificar; o costo máximo que no cabe entero en lo que queda |
| Advertencia, se puede confirmar | Una extracción manual que gasta más del doble de lo que toca por día |
| Reparto diario | El plan nunca pasa de lo que queda entre los días que faltan del ciclo |
| Recuperación automática | Se comprueba otra vez con el bloqueo tomado: si otra corrida cerró el hueco o el grupo se pausó, no se paga |
| Tope por corrida | Lo aplica Apify (`maxTotalChargeUsd`) |
| Corte | Si el saldo no alcanza, el plan del día se detiene y queda el motivo |

"Lo que queda" es el menor entre tu tope y el límite de Apify, menos lo consumido y menos el costo autorizado a corridas que siguen en curso.

- Si una corrida se detiene por su tope, sus grupos no se dan por cubiertos.
- Un lanzamiento sin respuesta nunca se repite: se busca entre las corridas nuevas y, si no aparece, se espera al webhook.
- Al renovarse el ciclo el plan diario continúa solo, con el nuevo saldo, si la extracción estaba activa. Nunca se amplía un plan ni un límite.
- `APIFY_LAUNCHES_DISABLED=1` en Vercel frena todos los lanzamientos, también el plan diario.
- "Procesar pendientes" no gasta crédito de Apify.

## Verificación

**Diagnóstico de conexión** compara el proyecto con lo que hay de verdad en Apify (token, Actor, esquema, Task, webhook, horario y presupuesto). No escribe ni lanza nada, y funciona antes de inicializar.

## Concurrencia

Cambios de cuenta, grupos, extracciones manuales, plan diario y recuperaciones usan un mismo bloqueo (`apify-account-ops`, en `apify_sync_locks`, 90 s). El cambio de cuenta exige además, en la base, tener ese bloqueo y que la activa siga siendo la comprobada.

## Seguridad

- Token y secreto del webhook en Vault. Cada cuenta tiene su propio secreto; no se copia nada entre cuentas.
- La configuración solo admite campos del esquema público del Actor.
- Solo `service_role` accede a las tablas. La API exige sesión de operador y nunca devuelve credenciales.
- Las vistas previas no modifican nada.

## Volver atrás

- **De cuenta:** elegir la principal y pulsar "Conectar y activar" (o "Cambiar sin reactivar").
- **De código:** desplegar la versión anterior; las tablas y columnas nuevas quedan sin uso. Ver `respaldo-y-reversion.md`.
- **De configuración:** los valores originales están en `apify_extraction_config.initial_state`.
