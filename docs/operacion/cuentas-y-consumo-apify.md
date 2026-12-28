# Cuentas de Apify, pausa y control de consumo

Todo se administra en **Panel → Revisar importados → Supervisión de extracciones**. No hace falta tocar Vercel para cambiar de cuenta.

## Puesta en marcha

1. Aplicar `supabase/migrations/20261227120000_apify_accounts.sql` en Supabase. Es idempotente y usa Vault, que ya viene activo.
2. Desplegar. Si se despliega antes, el sistema sigue funcionando con las variables de Vercel y el panel avisa que falta la migración.

La cuenta de siempre aparece como "Cuenta principal", activa, con las credenciales y límites que ya tenía en Vercel.

## Cuentas

> Los términos de Apify (4.3) no permiten crear ni usar varias cuentas personales sin su autorización. Al registrar una cuenta adicional hay que confirmar que se tiene; quedan guardados el correo, la fecha y la referencia. El sistema no puede verificarla: responde quien confirma.

| Acción | Qué hace |
|---|---|
| Agregar cuenta | Pide nombre, token y autorización. "Conectar y activar" valida el token, lo cifra, prepara Apify y activa la extracción |
| **Conectar y activar** | Con la cuenta elegida en el selector: la comprueba, crea lo que le falte, revisa el presupuesto, pausa la anterior, cambia y **enciende** la extracción. También reactiva la cuenta activa si está en pausa |
| Cambiar sin reactivar | Pausa la anterior y cambia, sin encender la nueva |
| Comprobar conexión | Revisa token, Task, webhook y Schedule |
| Preparar | Crea lo que falte, sin activar |
| Editar | Nombre, tope, corte automático y token (solo de la misma cuenta de Apify) |
| Eliminar | Pausa su Schedule y borra sus credenciales. Conserva el historial. No aplica a la original ni a la activa |

### Cuentas nuevas y vacías

No hay que crear nada en Apify. Al conectar se copia la configuración del proyecto (de la cuenta activa; si no responde, de la original o de otra ya conectada):

| Pieza | Qué se crea |
|---|---|
| Task | Mismo Actor, grupos, máximo por grupo y ventana. Sin máximo definido se usa 9: nunca queda sin límite |
| Webhook | Hacia producción, con secreto propio de la cuenta |
| Schedule | Misma frecuencia y zona horaria. Nace en pausa y se enciende solo si el presupuesto lo permite |
| Presupuesto | El predeterminado, con corte automático |

- En una cuenta que ya tenga algo, solo se completa lo que falta; no se pisa lo configurado. Si se borra la Task en Apify, se recrea al activar.
- El Actor (`apify/facebook-groups-scraper`) es público y de permisos limitados (revisado el 28/12/2026). Si su autor lo pasara a permisos completos, Apify exigiría aprobarlo una vez en su consola: no se puede hacer por API.
- El token debe poder crear Tasks, Schedules y webhooks. El token personal por defecto puede; uno restringido, no.

- Hay **una sola cuenta activa** y el cambio es siempre manual. No hay cambio automático por crédito agotado ni por error.
- Selector y "Agregar cuenta" están arriba; el resto, en "Administrar cuentas e historial".
- "Conectar y activar" enciende el Schedule: la corrida sale a su hora programada, no al instante. Si el último paso falla, ninguna cuenta queda gastando.
- Si no se puede pausar la cuenta anterior, no se cambia: habría dos gastando a la vez.
- Una corrida que termina después del cambio sí se guarda: cada cuenta tiene su webhook y su secreto.
- Si una cuenta inactiva lanza una corrida programada, se guarda lo extraído y se pausa su Schedule.
- La original puede dejar de depender de Vercel: en Editar, guarda su token.

## Presupuesto

| Necesidad | Dónde |
|---|---|
| Tope y corte automático por cuenta | Panel → Administrar cuentas → Editar |
| Frecuencia y publicaciones por grupo de la cuenta activa | Panel |
| Frenar todos los lanzamientos de la app | `APIFY_LAUNCHES_DISABLED=1` en Vercel. **No** detiene el Schedule |

- **Predeterminado:** una cuenta nueva toma el tope de la activa (si no tiene, el de la original, y si no, $4), sin pasar del máximo de su plan y con corte automático. Se puede cambiar en el alta o después.
- **Bloqueo:** al llegar al tope no se puede lanzar ni reactivar.
- **Advertencia:** si una corrida, o las que faltan hasta la renovación, pueden superar lo disponible, se pide confirmación. Se calcula con el costo máximo: grupos × publicaciones por grupo × costo por publicación medido.
- "Saldo disponible" es lo que queda hasta el menor entre tu tope y el límite de consumo que informa Apify.
- El corte se evalúa al terminar cada corrida: el consumo puede pasar del tope por la corrida en curso. Conviene un tope menor al crédito (4 con un crédito de 5).
- El corte nunca reactiva. Al renovarse el ciclo hay que reactivar en el panel.
- "Desde" respeta el máximo por grupo de la Task: trae las más recientes desde esa fecha, no todas.
- "Procesar pendientes" no gasta crédito de Apify.
- Las vistas previas no pueden modificar cuentas.

## Historial

Cada corrida guarda su cuenta y su costo facturado. Apify solo conserva las corridas recientes, así que las antiguas pueden aparecer "sin dato". Todo lo anterior a la migración se asignó a la cuenta original.

## Seguridad

- El token y el secreto del webhook se guardan en Supabase Vault. La tabla `apify_accounts` solo tiene referencias.
- Solo `service_role` puede leerla. La API del panel exige sesión de operador y nunca devuelve credenciales.
- El secreto del webhook lo genera el servidor y viaja en una cabecera, no en la URL.

## Volver atrás

En el panel, elige la principal en el selector y pulsa "Conectar y activar" (o "Cambiar sin reactivar"). Para revertir el código basta con desplegar la versión anterior: las columnas y la tabla nuevas quedan sin uso. Si guardaste el token de la principal en el panel, comprueba antes que `APIFY_TOKEN` en Vercel siga vigente.
