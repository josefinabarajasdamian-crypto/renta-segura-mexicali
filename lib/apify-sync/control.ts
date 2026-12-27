// Control operativo de la extracción: pausa del Schedule, frecuencia y tope
// de consumo. Las llamadas a Apify son solo de servidor (el panel importa de
// aquí constantes y tipos). Sin dependencias, para probarlo con `node --test`
// contra un Apify simulado.
//
// Nada de esto se ejecuta solo, salvo el corte por presupuesto, que está
// apagado mientras APIFY_BUDGET_AUTOPAUSE no valga exactamente 1.

type Env = Record<string, string | undefined>
type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

const API = 'https://api.apify.com/v2'

/** Error con un mensaje apto para mostrar al operador. */
export class ControlError extends Error {
  readonly status: number
  constructor(message: string, status = 409) {
    super(message)
    this.name = 'ControlError'
    this.status = status
  }
}

// ---- Frecuencia ---------------------------------------------------------

/** Frecuencias permitidas (horas). Divisores de 24: el intervalo es uniforme. */
export const INTERVAL_HOURS = [1, 2, 4, 6, 8, 12, 24] as const
export type IntervalHours = (typeof INTERVAL_HOURS)[number]

export function isIntervalHours(v: unknown): v is IntervalHours {
  return typeof v === 'number' && (INTERVAL_HOURS as readonly number[]).includes(v)
}

export function cronForInterval(hours: IntervalHours, minute = 0): string {
  const h = hours === 1 ? '*' : hours === 24 ? '0' : `*/${hours}`
  return `${minute} ${h} * * *`
}

/** Minutos entre corridas; null si el cron no es uno de los patrones simples. */
export function intervalMinutesFromCron(cron: string | null | undefined): number | null {
  const m = (cron ?? '').trim().match(/^(\S+) (\S+) \* \* \*$/)
  if (!m) return null
  const [, min, hour] = m
  const everyMin = min.match(/^\*\/(\d+)$/)
  if (everyMin && hour === '*') {
    const n = Number(everyMin[1])
    return n > 0 && 60 % n === 0 ? n : null
  }
  if (!/^\d+$/.test(min)) return null
  if (hour === '*') return 60
  const everyHour = hour.match(/^\*\/(\d+)$/)
  if (everyHour) {
    const n = Number(everyHour[1])
    return n > 0 && 24 % n === 0 ? n * 60 : null
  }
  return /^\d+$/.test(hour) ? 1440 : null
}

/** Ventana de extracción: el intervalo más un solape (10 min cada hora; 1 h si es mayor). */
export function windowMinutesForInterval(hours: IntervalHours): number {
  return hours * 60 + (hours === 1 ? 10 : 60)
}

function relativeWindowMinutes(value: unknown): number | null {
  const m = typeof value === 'string' ? value.trim().match(/^(\d+)\s*(minute|hour|day)s?$/i) : null
  if (!m) return null
  return Number(m[1]) * { minute: 1, hour: 60, day: 1440 }[m[2].toLowerCase() as 'minute' | 'hour' | 'day']
}

// ---- Volumen --------------------------------------------------------------

/** Opciones del panel. El actor aplica resultsLimit POR GRUPO. */
export const RESULTS_LIMITS = [3, 5, 9, 15, 20, 30, 50] as const
const MAX_RESULTS_LIMIT = 100

export function isResultsLimit(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_RESULTS_LIMIT
}

export interface TaskVolume {
  /** null = la Task no define un máximo. */
  resultsLimit: number | null
  groups: number
}

/**
 * Costo máximo de 30 días: Apify cobra por publicación, así que el tope es
 * grupos × publicaciones por grupo × corridas. Lo normal es gastar menos.
 */
export function maxMonthlyCostUsd(volume: TaskVolume, intervalMinutes: number, usdPerPost: number): number | null {
  if (volume.resultsLimit === null || volume.groups === 0 || intervalMinutes <= 0) return null
  const runs = (30 * 1440) / intervalMinutes
  return Math.round(volume.groups * volume.resultsLimit * runs * usdPerPost * 100) / 100
}

/** Costo real por publicación; null si no hay datos para calcularlo. */
export function costPerPostUsd(
  usage: ReadonlyArray<{ startedAt: string; usageTotalUsd?: number | null }>,
  runs: ReadonlyArray<{ started_at: string; posts_extracted: number }>,
): number | null {
  const billed = usage.filter((u) => typeof u.usageTotalUsd === 'number' && Number.isFinite(Date.parse(u.startedAt)))
  if (billed.length === 0) return null
  // Apify solo conserva las corridas recientes: se comparan las publicaciones
  // desde la más antigua que aún tiene costo.
  const since = Math.min(...billed.map((u) => Date.parse(u.startedAt)))
  const posts = runs.filter((r) => Date.parse(r.started_at) >= since).reduce((n, r) => n + r.posts_extracted, 0)
  const usd = billed.reduce((n, u) => n + (u.usageTotalUsd as number), 0)
  return posts > 0 && usd > 0 ? usd / posts : null
}

// ---- Presupuesto --------------------------------------------------------

export interface MonthlyUsage {
  usedUsd: number
  cycleStart: string | null
  cycleEnd: string | null
}

export interface BudgetState {
  status: 'sin_tope' | 'ok' | 'cerca' | 'excedido' | 'desconocido' | 'invalido'
  budgetUsd: number | null
  usage: MonthlyUsage | null
  autoPause: boolean
}

const NEAR = 0.8

export function evaluateBudget(env: Env, usage: MonthlyUsage | null): BudgetState {
  const raw = env.APIFY_MONTHLY_BUDGET_USD?.trim() ?? ''
  const autoPause = env.APIFY_BUDGET_AUTOPAUSE === '1'
  const base = { usage, autoPause }
  if (!raw) return { ...base, status: 'sin_tope', budgetUsd: null }
  const budgetUsd = Number(raw)
  if (!Number.isFinite(budgetUsd) || budgetUsd < 0) return { ...base, status: 'invalido', budgetUsd: null }
  if (!usage) return { ...base, status: 'desconocido', budgetUsd }
  const status = usage.usedUsd >= budgetUsd ? 'excedido' : usage.usedUsd >= budgetUsd * NEAR ? 'cerca' : 'ok'
  return { ...base, status, budgetUsd }
}

/**
 * Motivo por el que NO se debe lanzar una corrida de pago, o null si se puede.
 * Con tope definido y consumo desconocido se bloquea: mejor no gastar a ciegas.
 */
export function launchBlockReason(env: Env, budget: BudgetState): string | null {
  if (env.APIFY_LAUNCHES_DISABLED === '1') return 'Los lanzamientos están pausados (APIFY_LAUNCHES_DISABLED=1).'
  switch (budget.status) {
    case 'excedido':
      return `Se alcanzó el tope mensual de $${budget.budgetUsd} USD (consumo: $${budget.usage?.usedUsd.toFixed(2)}).`
    case 'desconocido':
      return 'No se pudo consultar el consumo de Apify y hay un tope definido. Intenta de nuevo.'
    case 'invalido':
      return 'APIFY_MONTHLY_BUDGET_USD no es un número válido.'
    default:
      return null
  }
}

// ---- API de Apify -------------------------------------------------------

export interface TaskSchedule {
  id: string
  name: string
  enabled: boolean
  cron: string
  nextRunAt: string | null
  /** También ejecuta otras Tasks o Actors. */
  shared: boolean
  /** La acción trae su propia ventana y anula la de la Task. */
  overridesWindow: boolean
  /** Igual, pero con el máximo de publicaciones. */
  overridesLimit: boolean
}

export interface ApifyControl {
  listTaskSchedules(): Promise<TaskSchedule[]>
  setEnabled(enabled: boolean): Promise<{ changed: string[]; total: number }>
  setInterval(hours: IntervalHours): Promise<{
    previous: { cron: string; window: string | null }
    current: { cron: string; window: string }
  }>
  taskVolume(): Promise<TaskVolume>
  setResultsLimit(limit: number): Promise<{ previous: number | null; current: number }>
  monthlyUsage(): Promise<MonthlyUsage>
}

export function createApifyControl(
  token: string,
  taskId: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): ApifyControl {
  const doFetch: FetchLike = opts.fetchImpl ?? fetch
  // Presupuesto de tiempo de toda la operación, no de cada llamada.
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000)

  async function call<T>(path: string, method: 'GET' | 'PUT' = 'GET', body?: unknown): Promise<T> {
    const res = await doFetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
      cache: 'no-store',
    })
    if (!res.ok) throw new ControlError(`Apify respondió HTTP ${res.status} en ${method} ${path.split('?')[0]}`, 502)
    return (await res.json()) as T
  }

  type RawSchedule = {
    id: string
    name?: string
    title?: string
    isEnabled?: boolean
    cronExpression?: string
    nextRunAt?: string | null
    actions?: Array<{ actorTaskId?: string; input?: unknown }>
  }

  async function listTaskSchedules(): Promise<TaskSchedule[]> {
    const list = await call<{ data?: { items?: Array<{ id: string }> } }>('/schedules?limit=1000')
    const ids = (list.data?.items ?? []).map((i) => i.id)
    const found: TaskSchedule[] = []
    // Un detalle que falle aborta todo: omitirlo haría creer que se pausó todo.
    for (let i = 0; i < ids.length; i += 10) {
      const details = await Promise.all(
        ids.slice(i, i + 10).map((id) => call<{ data: RawSchedule }>(`/schedules/${encodeURIComponent(id)}`)),
      )
      for (const { data: s } of details) {
        const own = (s.actions ?? []).filter((a) => a.actorTaskId === taskId)
        if (own.length === 0) continue
        found.push({
          id: s.id,
          name: s.title || s.name || s.id,
          enabled: s.isEnabled === true,
          cron: s.cronExpression ?? '',
          nextRunAt: s.nextRunAt ?? null,
          shared: own.length !== (s.actions ?? []).length,
          overridesWindow: own.some((a) => (JSON.stringify(a.input ?? null) ?? '').includes('onlyPostsNewerThan')),
          overridesLimit: own.some((a) => (JSON.stringify(a.input ?? null) ?? '').includes('resultsLimit')),
        })
      }
    }
    return found
  }

  const inputPath = `/actor-tasks/${encodeURIComponent(taskId)}/input`

  async function taskVolume(): Promise<TaskVolume> {
    const input = await call<{ resultsLimit?: unknown; startUrls?: unknown }>(inputPath)
    const limit = Number(input.resultsLimit)
    return {
      resultsLimit: Number.isFinite(limit) && limit > 0 ? limit : null,
      groups: Array.isArray(input.startUrls) ? input.startUrls.length : 0,
    }
  }

  function refuseShared(schedules: TaskSchedule[]) {
    const shared = schedules.filter((s) => s.shared)
    if (shared.length > 0) {
      throw new ControlError(
        `El Schedule "${shared[0].name}" también ejecuta otras Tasks. No se modificó nada; ajústalo en Apify.`,
      )
    }
  }

  return {
    listTaskSchedules,

    async setEnabled(enabled) {
      const all = await listTaskSchedules()
      if (all.length === 0) throw new ControlError('No hay ningún Schedule que ejecute esta Task en Apify.', 404)
      if (enabled && all.length > 1) {
        throw new ControlError(`Hay ${all.length} Schedules para esta Task. Reactiva en Apify solo el que corresponda.`)
      }
      const targets = all.filter((s) => s.enabled !== enabled)
      refuseShared(targets)
      const changed: string[] = []
      for (const s of targets) {
        try {
          await call(`/schedules/${encodeURIComponent(s.id)}`, 'PUT', { isEnabled: enabled })
        } catch (err) {
          const detail = err instanceof Error ? err.message : 'error'
          throw new ControlError(`Cambio incompleto (${changed.length} de ${targets.length} Schedules): ${detail}`, 502)
        }
        changed.push(s.id)
      }
      return { changed, total: all.length }
    },

    async setInterval(hours) {
      const all = await listTaskSchedules()
      if (all.length === 0) throw new ControlError('No hay ningún Schedule que ejecute esta Task en Apify.', 404)
      if (all.length > 1) throw new ControlError(`Hay ${all.length} Schedules para esta Task. Deja solo uno en Apify.`)
      refuseShared(all)
      const [schedule] = all
      if (schedule.overridesWindow) {
        throw new ControlError('El Schedule define su propia ventana de extracción. Quítala en Apify para usar la de la Task.')
      }

      const input = await call<{ onlyPostsNewerThan?: unknown }>(inputPath)
      const previousWindow = typeof input.onlyPostsNewerThan === 'string' ? input.onlyPostsNewerThan : null
      const minute = Number(schedule.cron.match(/^(\d+) /)?.[1] ?? 0)
      const cron = cronForInterval(hours, minute)
      const minutes = windowMinutesForInterval(hours)
      const window = `${minutes} minutes`

      const setWindow = () => call(inputPath, 'PUT', { onlyPostsNewerThan: window })
      const setCron = () => call(`/schedules/${encodeURIComponent(schedule.id)}`, 'PUT', { cronExpression: cron })
      // El orden garantiza que, si falla el segundo paso, quede solape y nunca
      // un hueco: al ampliar, primero la ventana; al reducir, primero el cron.
      const previousMinutes = relativeWindowMinutes(previousWindow)
      const widening = previousMinutes !== null && minutes > previousMinutes
      const steps = widening ? [setWindow, setCron] : [setCron, setWindow]
      await steps[0]()
      try {
        await steps[1]()
      } catch (err) {
        const detail = err instanceof Error ? err.message : 'error'
        throw new ControlError(
          `Cambio incompleto: se aplicó ${widening ? 'la ventana' : 'la frecuencia'} pero no ${widening ? 'la frecuencia' : 'la ventana'} (${detail}). Repite la operación.`,
          502,
        )
      }
      return { previous: { cron: schedule.cron, window: previousWindow }, current: { cron, window } }
    },

    taskVolume,

    async setResultsLimit(limit) {
      const schedules = await listTaskSchedules()
      if (schedules.some((s) => s.overridesLimit)) {
        throw new ControlError('El Schedule define su propio máximo de publicaciones. Quítalo en Apify para usar el de la Task.')
      }
      const { resultsLimit: previous } = await taskVolume()
      await call(inputPath, 'PUT', { resultsLimit: limit })
      return { previous, current: limit }
    },

    async monthlyUsage() {
      const body = await call<{
        data?: {
          monthlyUsageCycle?: { startAt?: string; endAt?: string }
          current?: { monthlyUsageUsd?: number }
        }
      }>('/users/me/limits')
      const usedUsd = body.data?.current?.monthlyUsageUsd
      if (typeof usedUsd !== 'number' || !Number.isFinite(usedUsd)) {
        throw new ControlError('Apify no devolvió el consumo mensual', 502)
      }
      return {
        usedUsd,
        cycleStart: body.data?.monthlyUsageCycle?.startAt ?? null,
        cycleEnd: body.data?.monthlyUsageCycle?.endAt ?? null,
      }
    },
  }
}

/** Consulta el consumo solo si hay un tope que vigilar. */
export async function checkBudget(env: Env, control: Pick<ApifyControl, 'monthlyUsage'>): Promise<BudgetState> {
  if (!env.APIFY_MONTHLY_BUDGET_USD?.trim()) return evaluateBudget(env, null)
  return evaluateBudget(env, await control.monthlyUsage().catch(() => null))
}

/**
 * Corte automático (opcional): pausa el Schedule al llegar al tope. Se llama
 * tras cada webhook, así que puede excederse por la corrida en curso. Nunca
 * reactiva nada y nunca lanza: devuelve el aviso a registrar, o null.
 */
export async function enforceBudget(env: Env, control: ApifyControl): Promise<string | null> {
  if (env.APIFY_BUDGET_AUTOPAUSE !== '1') return null
  // Un despliegue de vista previa comparte la cuenta con producción.
  if (env.VERCEL_ENV === 'preview') return null
  const budget = await checkBudget(env, control)
  if (budget.status === 'desconocido' || budget.status === 'invalido') {
    return `Corte por presupuesto sin verificar (${budget.status})`
  }
  if (budget.status !== 'excedido') return null
  try {
    const { changed } = await control.setEnabled(false)
    return changed.length > 0 ? `Tope de $${budget.budgetUsd} USD alcanzado: Schedule pausado` : null
  } catch (err) {
    return `Tope de $${budget.budgetUsd} USD alcanzado, pero NO se pudo pausar el Schedule: ${err instanceof Error ? err.message : 'error'}`
  }
}
