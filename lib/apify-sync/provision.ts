// Prepara una cuenta de Apify para el proyecto: Task, webhook y Schedule. Es
// idempotente (reutiliza lo que ya exista) y el Schedule nace SIEMPRE pausado.
// Nunca elimina nada en Apify.
import { ControlError, DEFAULT_RESULTS_LIMIT, type ApifyCall, type TaskSchedule } from './control.ts'

const NAME = 'renta-segura-extraccion'
const WEBHOOK_PATH = '/api/webhooks/apify'
const EVENTS = ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED', 'ACTOR.RUN.TIMED_OUT', 'ACTOR.RUN.ABORTED']

export interface TaskTemplate {
  actId: string
  options: unknown
  input: Record<string, unknown>
  schedule: { cron: string; timezone: string | null } | null
}

export async function readIdentity(call: ApifyCall): Promise<{ id: string; username: string }> {
  const body = await call<{ data?: { id?: string; username?: string } }>('/users/me')
  if (!body.data?.id) throw new Error('Apify no devolvió los datos de la cuenta')
  return { id: body.data.id, username: body.data.username ?? body.data.id }
}

const notFound = (err: unknown) => err instanceof ControlError && err.apifyStatus === 404
const taskPath = (id: string) => `/actor-tasks/${encodeURIComponent(id)}`

const hasGroups = (i: Record<string, unknown>) => Array.isArray(i.startUrls) && i.startUrls.length > 0
const hasLimit = (i: Record<string, unknown>) => Number(i.resultsLimit) > 0
const hasWindow = (i: Record<string, unknown>) => typeof i.onlyPostsNewerThan === 'string' && i.onlyPostsNewerThan.trim() !== ''

/** Configuración que se copiará: Actor, grupos, máximo por grupo, ventana y frecuencia. */
export async function readTaskTemplate(call: ApifyCall, taskId: string, schedules: TaskSchedule[]): Promise<TaskTemplate> {
  const [task, input] = await Promise.all([
    call<{ data?: { actId?: string; options?: unknown } }>(taskPath(taskId)),
    call<Record<string, unknown>>(`${taskPath(taskId)}/input`),
  ])
  if (!task.data?.actId) throw new ControlError('No se pudo leer la Task de origen')
  if (!hasGroups(input)) throw new ControlError('La Task de origen no tiene grupos de Facebook')
  const s = schedules[0]
  return {
    actId: task.data.actId,
    options: task.data.options ?? null,
    // Sin máximo por grupo, una corrida no tendría límite de costo.
    input: hasLimit(input) ? input : { ...input, resultsLimit: DEFAULT_RESULTS_LIMIT },
    schedule: s ? { cron: s.cron, timezone: s.timezone } : null,
  }
}

/** Lo que le falta a la Task para extraer con costo acotado; null si está completa. */
export async function taskInputProblem(call: ApifyCall, taskId: string): Promise<string | null> {
  const input = await call<Record<string, unknown>>(`${taskPath(taskId)}/input`)
  const missing = [
    ...(hasGroups(input) ? [] : ['los grupos de Facebook']),
    ...(hasLimit(input) ? [] : ['el máximo de publicaciones por grupo']),
  ]
  return missing.length > 0 ? `A la Task le falta: ${missing.join(' y ')}.` : null
}

export async function findTask(call: ApifyCall, taskId: string): Promise<string | null> {
  const found = await call<{ data?: { id?: string } }>(taskPath(taskId)).catch((err) => {
    if (notFound(err)) return null
    throw err
  })
  return found?.data?.id ?? null
}

/** El Actor debe existir para esa cuenta (público o suyo) antes de crear la Task. */
async function assertActor(call: ApifyCall, actId: string): Promise<void> {
  const actor = await call<{ data?: { isDeprecated?: boolean } }>(`/acts/${encodeURIComponent(actId)}`).catch((err) => {
    if (notFound(err)) throw new ControlError('El Actor de extracción no está disponible para esa cuenta de Apify.')
    throw err
  })
  if (actor.data?.isDeprecated) throw new ControlError('El Actor de extracción fue retirado por su autor.')
}

/**
 * Deja una Task completa: usa la registrada, la que tenga el nombre del
 * proyecto o una nueva copiada de la plantilla. En una existente solo rellena
 * lo que falta; nunca pisa lo ya configurado. Anota en `done` lo que creó.
 */
export async function ensureTask(call: ApifyCall, taskId: string | null, template: () => Promise<TaskTemplate>, done: string[]): Promise<string> {
  let id = taskId ? await findTask(call, taskId) : null
  if (!id) {
    const list = await call<{ data?: { items?: Array<{ id: string; name?: string }> } }>('/actor-tasks?limit=1000&desc=true')
    id = list.data?.items?.find((t) => t.name === NAME)?.id ?? null
  }
  if (id) {
    const input = await call<Record<string, unknown>>(`${taskPath(id)}/input`)
    if (hasGroups(input) && hasLimit(input)) return id
    const t = await template()
    const fill = {
      ...(hasGroups(input) ? {} : { startUrls: t.input.startUrls }),
      ...(hasLimit(input) ? {} : { resultsLimit: t.input.resultsLimit }),
      ...(hasWindow(input) || !hasWindow(t.input) ? {} : { onlyPostsNewerThan: t.input.onlyPostsNewerThan }),
    }
    await call(`${taskPath(id)}/input`, 'PUT', fill)
    done.push('configuración de la Task completada')
    return id
  }
  const t = await template()
  await assertActor(call, t.actId)
  const created = await call<{ data?: { id?: string } }>('/actor-tasks', 'POST', {
    actId: t.actId,
    name: NAME,
    title: 'Renta Segura: extracción de grupos',
    ...(t.options ? { options: t.options } : {}),
    input: t.input,
  })
  if (!created.data?.id) throw new ControlError('Apify no devolvió la Task creada', 502)
  done.push(`Task con ${(t.input.startUrls as unknown[]).length} grupos y máximo de ${t.input.resultsLimit} publicaciones por grupo`)
  return created.data.id
}

interface RawWebhook {
  id: string
  requestUrl?: string
  isEnabled?: boolean
  condition?: { actorId?: string | null; actorTaskId?: string | null }
}

/** Todos los webhooks de la cuenta que apuntan al proyecto. */
async function listProjectWebhooks(call: ApifyCall): Promise<RawWebhook[]> {
  const list = await call<{ data?: { items?: RawWebhook[] } }>('/webhooks?limit=1000&desc=true')
  return (list.data?.items ?? []).filter((w) => (w.requestUrl ?? '').includes(WEBHOOK_PATH))
}

const DISABLED = 'El webhook hacia Renta Segura está desactivado en Apify. Actívalo en la Task, pestaña Integrations.'
const allDisabled = (hooks: RawWebhook[]) => hooks.every((w) => w.isEnabled === false)

/**
 * Cuentas del panel: el webhook lo creó `ensureWebhook`, ligado a la Task y con
 * URL exacta. Devuelve el problema encontrado, o null si está bien.
 */
export async function webhookProblem(call: ApifyCall, taskId: string, expectedUrl: string): Promise<string | null> {
  const own = (await listProjectWebhooks(call)).filter((w) => w.condition?.actorTaskId === taskId && w.requestUrl === expectedUrl)
  if (own.length === 0) return 'Falta el webhook hacia Renta Segura.'
  return allDisabled(own) ? DISABLED : null
}

/**
 * Cuenta original, configurada a mano: el webhook puede estar ligado a la Task
 * o al Actor (que también avisa de las corridas de sus Tasks). Devuelve el
 * problema encontrado, o null si está bien.
 */
export async function originalWebhookProblem(call: ApifyCall, taskId: string): Promise<string | null> {
  const [hooks, task] = await Promise.all([
    listProjectWebhooks(call),
    call<{ data?: { actId?: string } }>(`/actor-tasks/${encodeURIComponent(taskId)}`),
  ])
  if (hooks.length === 0) return 'No se encontró en Apify un webhook hacia Renta Segura. Revísalo en la Task, pestaña Integrations.'
  const actId = task.data?.actId
  const own = hooks.filter(({ condition: c }) => c?.actorTaskId === taskId || (!c?.actorTaskId && !!actId && c?.actorId === actId))
  if (own.length === 0) return 'Hay un webhook hacia Renta Segura, pero está ligado a otra Task u otro Actor.'
  return allDisabled(own) ? DISABLED : null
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
  const existing = (await listProjectWebhooks(call)).find((w) => w.condition?.actorTaskId === taskId)
  if (existing) await call(`/webhooks/${encodeURIComponent(existing.id)}`, 'PUT', payload)
  else {
    await call('/webhooks', 'POST', payload)
    done.push('webhook hacia Renta Segura')
  }
}

/** Crea el Schedule, siempre EN PAUSA. Encenderlo es un paso aparte, tras revisar el presupuesto. */
export async function createPausedSchedule(call: ApifyCall, taskId: string, from: TaskTemplate['schedule'], done: string[]): Promise<void> {
  const payload = {
    name: NAME,
    title: 'Renta Segura: extracción programada',
    isEnabled: false,
    isExclusive: true,
    cronExpression: from?.cron || '0 0 * * *',
    timezone: from?.timezone || 'America/Tijuana',
    actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: taskId }],
  }
  // El nombre es único en la cuenta: si quedó uno nuestro de una Task borrada, se reutiliza.
  const list = await call<{ data?: { items?: Array<{ id: string; name?: string }> } }>('/schedules?limit=1000')
  const old = list.data?.items?.find((s) => s.name === NAME)
  if (old) await call(`/schedules/${encodeURIComponent(old.id)}`, 'PUT', payload)
  else await call('/schedules', 'POST', payload)
  done.push('horario')
}
