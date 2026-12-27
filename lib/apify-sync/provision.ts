// Prepara una cuenta de Apify para el proyecto: Task, webhook y Schedule. Es
// idempotente (reutiliza lo que ya exista) y el Schedule nace SIEMPRE pausado.
// Nunca elimina nada en Apify.
import type { ApifyCall, TaskSchedule } from './control'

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

/** Configuración de la Task que se copiará (grupos, máximo por grupo, ventana). */
export async function readTaskTemplate(call: ApifyCall, taskId: string, schedules: TaskSchedule[]): Promise<TaskTemplate> {
  const path = `/actor-tasks/${encodeURIComponent(taskId)}`
  const [task, input] = await Promise.all([
    call<{ data?: { actId?: string; options?: unknown } }>(path),
    call<Record<string, unknown>>(`${path}/input`),
  ])
  if (!task.data?.actId) throw new Error('No se pudo leer la Task de origen')
  const s = schedules[0]
  return { actId: task.data.actId, options: task.data.options ?? null, input, schedule: s ? { cron: s.cron, timezone: s.timezone } : null }
}

/** Task existente (por id o por el nombre del proyecto) o una nueva copiada de la plantilla. */
export async function ensureTask(call: ApifyCall, taskId: string | null, template: () => Promise<TaskTemplate>): Promise<string> {
  if (taskId) {
    const found = await call<{ data?: { id?: string } }>(`/actor-tasks/${encodeURIComponent(taskId)}`)
    if (!found.data?.id) throw new Error('La Task indicada no existe en esa cuenta')
    return found.data.id
  }
  const list = await call<{ data?: { items?: Array<{ id: string; name?: string }> } }>('/actor-tasks?limit=1000')
  const existing = list.data?.items?.find((t) => t.name === NAME)
  if (existing) return existing.id
  const t = await template()
  const created = await call<{ data?: { id?: string } }>('/actor-tasks', 'POST', {
    actId: t.actId,
    name: NAME,
    title: 'Renta Segura: extracción de grupos',
    ...(t.options ? { options: t.options } : {}),
    input: t.input,
  })
  if (!created.data?.id) throw new Error('Apify no devolvió la Task creada')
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
  if (own.length === 0) return 'Falta el webhook hacia Renta Segura: usa "Preparar".'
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
export async function ensureWebhook(call: ApifyCall, taskId: string, url: string, secret: string): Promise<void> {
  const payload = {
    eventTypes: EVENTS,
    condition: { actorTaskId: taskId },
    requestUrl: url,
    headersTemplate: JSON.stringify({ 'x-apify-secret': secret }),
  }
  const existing = (await listProjectWebhooks(call)).find((w) => w.condition?.actorTaskId === taskId)
  if (existing) await call(`/webhooks/${encodeURIComponent(existing.id)}`, 'PUT', payload)
  else await call('/webhooks', 'POST', payload)
}

export async function createPausedSchedule(call: ApifyCall, taskId: string, from: TaskTemplate['schedule']): Promise<void> {
  await call('/schedules', 'POST', {
    name: NAME,
    title: 'Renta Segura: extracción programada',
    isEnabled: false,
    isExclusive: true,
    cronExpression: from?.cron || '0 0 * * *',
    timezone: from?.timezone || 'America/Tijuana',
    actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: taskId }],
  })
}
