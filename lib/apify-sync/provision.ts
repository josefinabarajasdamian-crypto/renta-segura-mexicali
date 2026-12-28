// Lleva una cuenta de Apify al estado que define el proyecto: Task, webhook y
// Schedule. Todo es idempotente: busca antes de crear, compara antes de escribir
// y vuelve a buscar si Apify no contesta. El Schedule nace SIEMPRE en pausa y
// nada aquí lanza corridas, enciende horarios ni elimina recursos.
import { ControlError, NO_RESPONSE, relativeWindowMinutes, type ApifyCall, type ApifyControl, type TaskSchedule } from './control.ts'
import { inputErrors, type DesiredState, type InputSchema, type RunInput } from './project.ts'

const NAME = 'renta-segura-extraccion'
const WEBHOOK_PATH = '/api/webhooks/apify'
const EVENTS = ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED', 'ACTOR.RUN.TIMED_OUT', 'ACTOR.RUN.ABORTED']

const status = (err: unknown) => (err instanceof ControlError ? err.apifyStatus : undefined)
const taskPath = (id: string) => `/actor-tasks/${encodeURIComponent(id)}`
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>]
  const keys = new Set([...Object.keys(x), ...Object.keys(y)])
  return [...keys].every((k) => same(x[k], y[k]))
}
/** `want` ya está en `have` (que puede traer campos que no nos incumben). */
const covers = (have: Record<string, unknown>, want: Record<string, unknown>) => Object.keys(want).every((k) => same(have[k], want[k]))

export async function readIdentity(call: ApifyCall): Promise<{ id: string; username: string }> {
  const body = await call<{ data?: { id?: string; username?: string } }>('/users/me')
  if (!body.data?.id) throw new ControlError('Apify no devolvió los datos de la cuenta', 502)
  return { id: body.data.id, username: body.data.username ?? body.data.id }
}

// ---- Actor ----------------------------------------------------------------

/** Actor accesible para esa cuenta, sin permisos de más, y su esquema oficial. */
export async function loadActorSchema(call: ApifyCall, actorId: string): Promise<InputSchema> {
  const path = `/acts/${encodeURIComponent(actorId)}`
  const actor = await call<{ data?: { isDeprecated?: boolean; actorPermissionLevel?: string } }>(path).catch((err) => {
    if (status(err) === 404) throw new ControlError('El Actor de extracción no está disponible para esa cuenta de Apify.')
    throw err
  })
  if (actor.data?.isDeprecated) throw new ControlError('El Actor de extracción fue retirado por su autor.')
  // Con permisos completos el Actor podría leer toda la cuenta, y Apify exige
  // aprobarlo a mano en su consola: no se sigue sin que lo decida una persona.
  if (actor.data?.actorPermissionLevel !== 'LIMITED_PERMISSIONS') {
    throw new ControlError('El Actor de extracción ya no usa permisos limitados. Revísalo en Apify antes de continuar.')
  }
  const build = await call<{ data?: { actorDefinition?: { input?: InputSchema | null } | null; inputSchema?: string | null } }>(`${path}/builds/default`)
  const schema = build.data?.actorDefinition?.input ?? parseSchema(build.data?.inputSchema)
  if (!schema?.properties) throw new ControlError('Apify no devolvió el esquema del Actor.', 502)
  return schema
}

function parseSchema(text: string | null | undefined): InputSchema | null {
  try {
    return text ? (JSON.parse(text) as InputSchema) : null
  } catch {
    return null
  }
}

/** Contra el esquema publicado y, además, con el validador de la propia Apify. */
export async function validateInputs(call: ApifyCall, actorId: string, inputs: RunInput[]): Promise<void> {
  const schema = await loadActorSchema(call, actorId)
  for (const input of inputs) {
    const errors = inputErrors(schema, input)
    if (errors.length > 0) throw new ControlError(`La configuración no cumple el esquema del Actor: ${errors.join(', ')}.`)
    await call(`/actors/${encodeURIComponent(actorId)}/validate-input`, 'POST', input).catch((err) => {
      if (status(err) === 400) throw new ControlError('Apify rechazó la configuración: no cumple el esquema del Actor.')
      // Si el validador no responde basta la comprobación local, ya hecha.
    })
  }
}

// ---- Task -----------------------------------------------------------------

interface RawTask {
  id: string
  name?: string
  actId?: string
  options?: Record<string, unknown> | null
}

export async function findTask(call: ApifyCall, taskId: string): Promise<RawTask | null> {
  const found = await call<{ data?: RawTask }>(taskPath(taskId)).catch((err) => {
    if (status(err) === 404) return null
    throw err
  })
  return found?.data?.id ? found.data : null
}

const readInput = (call: ApifyCall, taskId: string) => call<Record<string, unknown>>(`${taskPath(taskId)}/input`)

/**
 * Crea y, si no se sabe si se creó (sin respuesta, o el nombre ya existe),
 * busca lo creado: repetir nunca duplica.
 */
async function createOnce<T>(create: () => Promise<T | null>, find: () => Promise<T | null>, what: string): Promise<T> {
  try {
    const made = await create()
    if (made) return made
  } catch (err) {
    const code = status(err)
    if (code !== NO_RESPONSE && code !== 409 && !(code !== undefined && code >= 500) && !/not-unique/.test(String(err))) throw err
    const found = await find()
    if (found) return found
    throw err
  }
  throw new ControlError(`Apify no devolvió ${what}`, 502)
}

/** La Task de la cuenta: la registrada, la que tenga nuestro nombre o una nueva. */
export async function ensureTask(
  call: ApifyCall,
  o: { taskId: string | null; actorId: string; desired: DesiredState; mayCreate: boolean },
  done: string[],
): Promise<string> {
  const byName = async () => {
    const list = await call<{ data?: { items?: RawTask[] } }>('/actor-tasks?limit=1000&desc=true')
    const item = list.data?.items?.find((t) => t.name === NAME)
    return item ? findTask(call, item.id) : null
  }
  const task = (o.taskId ? await findTask(call, o.taskId) : null) ?? (o.mayCreate ? await byName() : null)
  if (task) {
    if (task.actId && task.actId !== o.actorId) throw new ControlError('La Task de esa cuenta usa otro Actor. Cámbiale el nombre en Apify y vuelve a intentarlo.')
    return task.id
  }
  if (!o.mayCreate) throw new ControlError('La Task de la cuenta original ya no existe en Apify.')
  const created = await createOnce(
    async () =>
      (
        await call<{ data?: RawTask }>('/actor-tasks', 'POST', {
          actId: o.actorId,
          name: NAME,
          title: 'Renta Segura: extracción de grupos',
          options: o.desired.options,
          input: o.desired.input,
        })
      ).data ?? null,
    byName,
    'la Task creada',
  )
  done.push('Task')
  return created.id
}

// ---- Schedule -------------------------------------------------------------

const scheduleActions = (taskId: string, d: DesiredState) =>
  d.overrides.map((input) => ({ type: 'RUN_ACTOR_TASK', actorTaskId: taskId, ...(input ? { input } : {}) }))

function scheduleMatches(s: TaskSchedule, d: DesiredState): boolean {
  return s.cron === d.cron && s.timezone === d.timezone && same(s.actions.map((a) => a.input), d.overrides)
}

function onlySchedule(schedules: TaskSchedule[]): TaskSchedule | null {
  if (schedules.length > 1) throw new ControlError(`Hay ${schedules.length} Schedules para esta Task. Deja solo uno en Apify.`)
  if (schedules[0]?.shared) throw new ControlError(`El Schedule "${schedules[0].name}" también ejecuta otras Tasks. No se modificó nada; ajústalo en Apify.`)
  return schedules[0] ?? null
}

/** Crea el Schedule, siempre EN PAUSA. Encenderlo es otro paso, tras revisar el presupuesto. */
async function createPausedSchedule(call: ApifyCall, taskId: string, d: DesiredState): Promise<void> {
  const payload = {
    name: NAME,
    title: 'Renta Segura: extracción programada',
    isEnabled: false,
    isExclusive: true,
    cronExpression: d.cron,
    timezone: d.timezone,
    actions: scheduleActions(taskId, d),
  }
  const byName = async () => {
    const list = await call<{ data?: { items?: Array<{ id: string; name?: string }> } }>('/schedules?limit=1000')
    return list.data?.items?.find((s) => s.name === NAME) ?? null
  }
  // El nombre es único en la cuenta: si quedó uno nuestro de una Task borrada, se reutiliza.
  const old = await byName()
  const made = old ?? (await createOnce(async () => (await call<{ data?: { id: string } }>('/schedules', 'POST', payload)).data ?? null, byName, 'el Schedule creado'))
  if (old) await call(`/schedules/${encodeURIComponent(made.id)}`, 'PUT', payload)
}

/**
 * Deja la Task y el Schedule como dice el proyecto. Solo escribe lo que difiere
 * y nunca cambia si el Schedule está encendido o en pausa. El orden evita
 * huecos: al ampliar la ventana, primero la Task; al reducirla, primero el horario.
 */
export async function applyDesired(call: ApifyCall, control: ApifyControl, taskId: string, d: DesiredState, done: string[]): Promise<void> {
  const [task, input, schedules] = await Promise.all([findTask(call, taskId), readInput(call, taskId), control.listTaskSchedules()])
  const current = onlySchedule(schedules)
  const syncInput = async () => {
    if (!covers(input, d.input)) {
      await call(`${taskPath(taskId)}/input`, 'PUT', d.input)
      done.push('grupos y límites')
    }
    if (!covers(task?.options ?? {}, d.options)) await call(taskPath(taskId), 'PUT', { options: { ...(task?.options ?? {}), ...d.options } })
  }
  const syncSchedule = async () => {
    if (!current) {
      await createPausedSchedule(call, taskId, d)
      done.push('horario en pausa')
    } else if (!scheduleMatches(current, d)) {
      await call(`/schedules/${encodeURIComponent(current.id)}`, 'PUT', { cronExpression: d.cron, timezone: d.timezone, actions: scheduleActions(taskId, d) })
      done.push('horario actualizado')
    }
  }
  const before = relativeWindowMinutes(input.onlyPostsNewerThan)
  const after = relativeWindowMinutes(d.input.onlyPostsNewerThan)
  const shrinking = before !== null && after !== null && after < before
  if (shrinking) {
    await syncSchedule()
    await syncInput()
  } else {
    await syncInput()
    await syncSchedule()
  }
}

// ---- Webhook --------------------------------------------------------------

interface RawWebhook {
  id: string
  requestUrl?: string
  isEnabled?: boolean
  eventTypes?: string[]
  condition?: { actorId?: string | null; actorTaskId?: string | null }
}

/** Todos los webhooks de la cuenta que apuntan al proyecto. */
async function listProjectWebhooks(call: ApifyCall): Promise<RawWebhook[]> {
  const list = await call<{ data?: { items?: RawWebhook[] } }>('/webhooks?limit=1000&desc=true')
  return (list.data?.items ?? []).filter((w) => (w.requestUrl ?? '').includes(WEBHOOK_PATH))
}

export function webhookUrl(baseUrl: string, accountId: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${WEBHOOK_PATH}?account=${accountId}`
}

/** Crea o corrige el webhook. El secreto va en una cabecera, nunca en la URL. */
export async function ensureWebhook(call: ApifyCall, taskId: string, url: string, secret: string, done: string[]): Promise<void> {
  const payload = {
    eventTypes: EVENTS,
    condition: { actorTaskId: taskId },
    requestUrl: url,
    headersTemplate: JSON.stringify({ 'x-apify-secret': secret }),
  }
  const find = async () => (await listProjectWebhooks(call)).find((w) => w.condition?.actorTaskId === taskId) ?? null
  const existing = await find()
  if (existing) {
    await call(`/webhooks/${encodeURIComponent(existing.id)}`, 'PUT', payload)
    return
  }
  await createOnce(async () => (await call<{ data?: RawWebhook }>('/webhooks', 'POST', payload)).data ?? null, find, 'el webhook creado')
  done.push('webhook')
}

/**
 * Problema del webhook, o null. En la cuenta original (`expectedUrl` null) se
 * configuró a mano: puede estar ligado a la Task o al Actor, que también avisa
 * de las corridas de sus Tasks.
 */
export async function webhookProblem(call: ApifyCall, task: { id: string; actId?: string }, expectedUrl: string | null): Promise<string | null> {
  const hooks = await listProjectWebhooks(call)
  const own = hooks.filter(({ condition: c, requestUrl }) =>
    expectedUrl === null
      ? c?.actorTaskId === task.id || (!c?.actorTaskId && !!task.actId && c?.actorId === task.actId)
      : c?.actorTaskId === task.id && requestUrl === expectedUrl,
  )
  if (own.length === 0) {
    if (expectedUrl !== null) return 'Falta el webhook hacia Renta Segura.'
    return hooks.length === 0
      ? 'No se encontró en Apify un webhook hacia Renta Segura. Revísalo en la Task, pestaña Integrations.'
      : 'Hay un webhook hacia Renta Segura, pero está ligado a otra Task u otro Actor.'
  }
  const live = own.filter((w) => w.isEnabled !== false)
  if (live.length === 0) return 'El webhook hacia Renta Segura está desactivado en Apify. Actívalo en la Task, pestaña Integrations.'
  if (!live.some((w) => !w.eventTypes || w.eventTypes.includes(EVENTS[0]))) return 'El webhook no avisa cuando una corrida termina bien.'
  return null
}

// ---- Diagnóstico ----------------------------------------------------------

/** Compara lo que hay en Apify con lo que define el proyecto. Solo lee. */
export async function inspect(
  call: ApifyCall,
  control: ApifyControl,
  o: { taskId: string; actorId: string; desired: DesiredState | null; webhookUrl: string | null },
): Promise<string[]> {
  const task = await findTask(call, o.taskId)
  if (!task) return ['La Task ya no existe en Apify.']
  const [input, webhook, schedules] = await Promise.all([readInput(call, task.id), webhookProblem(call, task, o.webhookUrl), control.listTaskSchedules()])
  const problems = webhook ? [webhook] : []
  if (task.actId && task.actId !== o.actorId) problems.push('La Task usa otro Actor.')
  if (schedules.length === 0) problems.push('Falta el Schedule de la extracción.')
  if (schedules.length > 1) problems.push(`Hay ${schedules.length} Schedules para esta Task. Deja solo uno en Apify.`)
  if (schedules.some((s) => s.shared)) problems.push('El Schedule también ejecuta otras Tasks.')
  if (o.desired) {
    if (!covers(input, o.desired.input) || !covers(task.options ?? {}, o.desired.options)) problems.push('Los grupos o límites de Apify no coinciden con los de Renta Segura.')
    if (schedules.length === 1 && !scheduleMatches(schedules[0], o.desired)) problems.push('El horario de Apify no coincide con el de Renta Segura.')
  }
  return problems
}
