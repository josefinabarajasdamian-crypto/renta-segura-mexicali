// Control operativo de la extracción: pausa del Schedule, frecuencia y tope
// de consumo. Las llamadas a Apify son solo de servidor (el panel importa de
// aquí constantes y tipos). Sin dependencias, para probarlo con `node --test`
// contra un Apify simulado.
//
// Nada de esto se ejecuta solo, salvo el corte por presupuesto, y solo si la
// cuenta lo tiene activado.

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

const API = 'https://api.apify.com/v2'

/** Error con un mensaje apto para mostrar al operador. */
export class ControlError extends Error {
  readonly status: number
  /** Código HTTP que devolvió Apify, si el error viene de ahí. */
  readonly apifyStatus?: number
  /** Código para el panel (p. ej. budget_warning: se puede confirmar y repetir). */
  readonly code?: string
  constructor(message: string, status = 409, apifyStatus?: number, code?: string) {
    super(message)
    this.name = 'ControlError'
    this.status = status
    this.apifyStatus = apifyStatus
    this.code = code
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

/** Medido en diciembre de 2026. Solo se usa mientras no haya corridas con costo registrado. */
export const FALLBACK_USD_PER_POST = 0.007

/** Costo real por publicación, según las corridas con costo conocido. */
export function usdPerPostFrom(runs: ReadonlyArray<{ posts_extracted: number; cost_usd: number | string | null }>): number {
  const billed = runs.filter((r) => r.cost_usd !== null && r.posts_extracted > 0)
  const posts = billed.reduce((n, r) => n + r.posts_extracted, 0)
  const usd = billed.reduce((n, r) => n + Number(r.cost_usd), 0)
  return posts > 0 && usd > 0 ? usd / posts : FALLBACK_USD_PER_POST
}

/** Costo máximo de una corrida; null si la Task no define un máximo por grupo. */
export function maxRunCostUsd(volume: TaskVolume | null, usdPerPost: number): number | null {
  if (!volume || volume.resultsLimit === null || volume.groups === 0) return null
  return volume.groups * volume.resultsLimit * usdPerPost
}

/** Máximo por grupo con "Desde" si la Task no define uno. */
export const DEFAULT_RESULTS_LIMIT = 9

/**
 * Input de una extracción manual. Con "Desde" respeta el máximo por grupo de la
 * Task (antes pedía 100 fijos). Sin fecha, la Task corre con su propio input.
 */
export function manualRunInput(from: string | undefined, volume: TaskVolume | null): Record<string, unknown> {
  if (!from) return {}
  return { onlyPostsNewerThan: from, resultsLimit: volume?.resultsLimit ?? DEFAULT_RESULTS_LIMIT, viewOption: 'CHRONOLOGICAL' }
}

// ---- Presupuesto --------------------------------------------------------

/** Límites de una cuenta (del panel o, en la original, de Vercel). */
export interface Limits {
  budgetUsd: number | null
  invalid: boolean
  autoPause: boolean
  launchesDisabled: boolean
}

export interface MonthlyUsage {
  usedUsd: number
  /** Consumo máximo que permite Apify en el ciclo. */
  limitUsd: number | null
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

/** Tope de una cuenta nueva si ninguna otra define uno (USD por ciclo). */
export const DEFAULT_BUDGET_USD = 4

/** Presupuesto propuesto para una cuenta nueva: el de la activa o, si no tiene, el de la original. */
export function defaultBudgetUsd(accounts: ReadonlyArray<{ isActive: boolean; isOriginal: boolean; budgetUsd: number | null }>): number {
  return accounts.find((a) => a.isActive)?.budgetUsd ?? accounts.find((a) => a.isOriginal)?.budgetUsd ?? DEFAULT_BUDGET_USD
}

export function evaluateBudget(limits: Limits, usage: MonthlyUsage | null): BudgetState {
  const { budgetUsd, autoPause } = limits
  const base = { usage, autoPause, budgetUsd }
  if (limits.invalid) return { ...base, status: 'invalido' }
  if (budgetUsd === null) return { ...base, status: 'sin_tope' }
  if (!usage) return { ...base, status: 'desconocido' }
  const status = usage.usedUsd >= budgetUsd ? 'excedido' : usage.usedUsd >= budgetUsd * NEAR ? 'cerca' : 'ok'
  return { ...base, status }
}

/**
 * Motivo por el que NO se debe lanzar una corrida de pago, o null si se puede.
 * Con tope definido y consumo desconocido se bloquea: mejor no gastar a ciegas.
 */
export function launchBlockReason(limits: Limits, budget: BudgetState): string | null {
  if (limits.launchesDisabled) return 'Los lanzamientos están pausados (APIFY_LAUNCHES_DISABLED=1).'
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

/** Lo que queda por gastar en el ciclo: el menor entre tu tope y el límite de Apify. Null si no se sabe. */
export function remainingUsd(budget: BudgetState): number | null {
  if (!budget.usage) return null
  const caps = [budget.budgetUsd, budget.usage.limitUsd].filter((n): n is number => n !== null)
  return caps.length === 0 ? null : Math.max(0, Math.min(...caps) - budget.usage.usedUsd)
}

const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * Advertencia (no bloqueo) si una corrida, o las que quedan del ciclo, pueden
 * superar lo disponible. Usa el costo MÁXIMO: lo normal es gastar menos.
 */
export function budgetWarning(o: {
  mode: 'run' | 'schedule'
  volume: TaskVolume | null
  usdPerPost: number
  budget: BudgetState
  intervalMinutes?: number | null
  now?: number
}): string | null {
  const left = remainingUsd(o.budget)
  if (left === null) return null
  const perRun = maxRunCostUsd(o.volume, o.usdPerPost)
  if (perRun === null) return `No se puede estimar el costo: falta un máximo de publicaciones por grupo. Te quedan ${usd(left)}.`
  if (perRun > left) return `Una corrida puede costar hasta ${usd(perRun)} y solo te quedan ${usd(left)} en este ciclo.`
  if (o.mode === 'run' || !o.intervalMinutes || !o.budget.usage?.cycleEnd) return null
  const runs = Math.ceil((Date.parse(o.budget.usage.cycleEnd) - (o.now ?? Date.now())) / (o.intervalMinutes * 60_000))
  if (!(runs > 0) || perRun * runs <= left) return null
  return `Hasta que se renueve el ciclo faltan ${runs} corridas, que pueden costar hasta ${usd(perRun * runs)}. Te quedan ${usd(left)}: alcanza para unas ${Math.floor(left / perRun)}.`
}

// ---- API de Apify -------------------------------------------------------

export interface TaskSchedule {
  id: string
  name: string
  enabled: boolean
  cron: string
  timezone: string | null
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

export type ApifyCall = <T>(path: string, method?: 'GET' | 'PUT' | 'POST', body?: unknown) => Promise<T>

/** Cliente mínimo de Apify. El token viaja en la cabecera; los errores solo citan la ruta. */
export function createApifyCall(token: string, opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {}): ApifyCall {
  const doFetch: FetchLike = opts.fetchImpl ?? fetch
  // Presupuesto de tiempo de toda la operación, no de cada llamada.
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000)
  return async <T>(path: string, method: 'GET' | 'PUT' | 'POST' = 'GET', body?: unknown): Promise<T> => {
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
    if (!res.ok) {
      // Del error de Apify solo se cita su tipo (un identificador), nunca el texto.
      const type = ((await res.json().catch(() => null)) as { error?: { type?: unknown } } | null)?.error?.type
      const detail = typeof type === 'string' && /^[a-z0-9-]{1,60}$/.test(type) ? `, ${type}` : ''
      throw new ControlError(`Apify respondió HTTP ${res.status}${detail} en ${method} ${path.split('?')[0]}`, 502, res.status)
    }
    return (await res.json()) as T
  }
}

export function createApifyControl(
  token: string,
  taskId: string,
  opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {},
): ApifyControl {
  const call = createApifyCall(token, opts)

  type RawSchedule = {
    id: string
    name?: string
    title?: string
    isEnabled?: boolean
    cronExpression?: string
    timezone?: string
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
          timezone: s.timezone ?? null,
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
          limits?: { maxMonthlyUsageUsd?: number }
          current?: { monthlyUsageUsd?: number }
        }
      }>('/users/me/limits')
      const usedUsd = body.data?.current?.monthlyUsageUsd
      if (typeof usedUsd !== 'number' || !Number.isFinite(usedUsd)) {
        throw new ControlError('Apify no devolvió el consumo mensual', 502)
      }
      const limitUsd = body.data?.limits?.maxMonthlyUsageUsd
      return {
        usedUsd,
        limitUsd: typeof limitUsd === 'number' && Number.isFinite(limitUsd) ? limitUsd : null,
        cycleStart: body.data?.monthlyUsageCycle?.startAt ?? null,
        cycleEnd: body.data?.monthlyUsageCycle?.endAt ?? null,
      }
    },
  }
}

/** Consulta el consumo solo si hay un tope que vigilar. */
export async function checkBudget(limits: Limits, control: Pick<ApifyControl, 'monthlyUsage'>): Promise<BudgetState> {
  if (limits.budgetUsd === null) return evaluateBudget(limits, null)
  return evaluateBudget(limits, await control.monthlyUsage().catch(() => null))
}

/**
 * Antes de encender el Schedule: bloquea si ya se llegó al tope y pide
 * confirmación (code budget_warning) si lo que queda puede no alcanzar.
 */
export async function assertCanResume(limits: Limits, control: ApifyControl, usdPerPost: number, confirmed: boolean): Promise<void> {
  const budget = evaluateBudget(limits, await control.monthlyUsage().catch(() => null))
  const blocked = launchBlockReason(limits, budget)
  if (blocked) throw new ControlError(blocked)
  if (confirmed) return
  const [volume, schedules] = await Promise.all([control.taskVolume(), control.listTaskSchedules()])
  const warning = budgetWarning({ mode: 'schedule', volume, usdPerPost, budget, intervalMinutes: intervalMinutesFromCron(schedules[0]?.cron) })
  if (warning) throw new ControlError(warning, 409, undefined, 'budget_warning')
}

/**
 * Corte automático (opcional): pausa el Schedule al llegar al tope. Se llama
 * tras cada webhook, así que puede excederse por la corrida en curso. Nunca
 * reactiva nada y nunca lanza: devuelve el aviso a registrar, o null.
 */
export async function enforceBudget(limits: Limits, control: ApifyControl): Promise<string | null> {
  if (!limits.autoPause) return null
  const budget = await checkBudget(limits, control)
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
