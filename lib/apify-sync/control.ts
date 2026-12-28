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

export function relativeWindowMinutes(value: unknown): number | null {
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

/** Lo máximo que puede traer un ciclo (una corrida de cada grupo activo). */
export interface Volume {
  groups: number
  /** Corridas por ciclo: una por cada máximo distinto. */
  runs: number
  maxPosts: number
}

/**
 * Costo máximo de 30 días: Apify cobra por publicación, así que el tope es
 * publicaciones por ciclo × ciclos. Lo normal es gastar menos.
 */
export function maxMonthlyCostUsd(volume: Volume, intervalMinutes: number, usdPerPost: number): number | null {
  if (volume.maxPosts === 0 || intervalMinutes <= 0) return null
  return Math.round(((30 * 1440) / intervalMinutes) * volume.maxPosts * usdPerPost * 100) / 100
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

/** Costo máximo de un ciclo de corridas; null si no hay nada que extraer o no se sabe. */
export function maxRunCostUsd(volume: Volume | null, usdPerPost: number): number | null {
  return volume && volume.maxPosts > 0 ? volume.maxPosts * usdPerPost : null
}

/** Máximo por grupo si la Task con la que se inicializa no define uno. */
export const DEFAULT_RESULTS_LIMIT = 9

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
  status: 'ok' | 'cerca' | 'excedido' | 'desconocido' | 'invalido'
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

/**
 * El tope efectivo es el menor entre el tuyo y el límite que Apify aplica a la
 * cuenta. Sin consumo verificado, o sin ningún límite conocido, el estado es
 * 'desconocido': no se puede asegurar que un gasto quepa.
 */
export function evaluateBudget(limits: Limits, usage: MonthlyUsage | null): BudgetState {
  const { budgetUsd, autoPause } = limits
  const base = { usage, autoPause, budgetUsd }
  if (limits.invalid) return { ...base, status: 'invalido' }
  const caps = [budgetUsd, usage?.limitUsd ?? null].filter((n): n is number => n !== null)
  if (!usage || caps.length === 0) return { ...base, status: 'desconocido' }
  const cap = Math.min(...caps)
  const status = usage.usedUsd >= cap ? 'excedido' : usage.usedUsd >= cap * NEAR ? 'cerca' : 'ok'
  return { ...base, status }
}

/**
 * Motivo por el que NO se debe lanzar una corrida de pago, o null si se puede.
 * Si el consumo no se puede verificar se bloquea siempre: nunca se gasta a ciegas.
 */
export function launchBlockReason(limits: Limits, budget: BudgetState): string | null {
  if (limits.launchesDisabled) return 'Los lanzamientos están pausados (APIFY_LAUNCHES_DISABLED=1).'
  switch (budget.status) {
    case 'excedido':
      return `Se alcanzó el ${budget.budgetUsd !== null && (budget.usage?.limitUsd == null || budget.budgetUsd <= budget.usage.limitUsd) ? `tope mensual de $${budget.budgetUsd}` : `límite de Apify de $${budget.usage?.limitUsd}`} USD (consumo: $${budget.usage?.usedUsd.toFixed(2)}).`
    case 'desconocido':
      return 'No se pudo verificar el consumo de Apify, así que no se gasta nada. Intenta de nuevo.'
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
 * Advertencia (no bloqueo): las corridas programadas que faltan del ciclo pueden
 * superar lo disponible. Usa el costo MÁXIMO: lo normal es gastar menos.
 */
export function budgetWarning(o: {
  volume: Volume | null
  usdPerPost: number
  budget: BudgetState
  intervalMinutes?: number | null
  now?: number
}): string | null {
  const left = remainingUsd(o.budget)
  const perRun = maxRunCostUsd(o.volume, o.usdPerPost)
  if (left === null || perRun === null || !o.intervalMinutes || !o.budget.usage?.cycleEnd) return null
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
  /** Acciones que ejecutan la Task, con su input propio si lo traen. */
  actions: Array<{ input: Record<string, unknown> | null }>
}

export interface ApifyControl {
  listTaskSchedules(): Promise<TaskSchedule[]>
  setEnabled(enabled: boolean): Promise<{ changed: string[]; total: number }>
  monthlyUsage(): Promise<MonthlyUsage>
}

/** `apifyStatus` cuando no hubo respuesta: no se sabe si la operación se hizo. */
export const NO_RESPONSE = 0

export type ApifyCall = <T>(path: string, method?: 'GET' | 'PUT' | 'POST', body?: unknown) => Promise<T>

/** Cliente mínimo de Apify. El token viaja en la cabecera; los errores solo citan la ruta. */
export function createApifyCall(token: string, opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {}): ApifyCall {
  const doFetch: FetchLike = opts.fetchImpl ?? fetch
  // Presupuesto de tiempo de toda la operación, no de cada llamada.
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 10_000)
  return async <T>(path: string, method: 'GET' | 'PUT' | 'POST' = 'GET', body?: unknown): Promise<T> => {
    const send = () =>
      doFetch(`${API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        cache: 'no-store',
      })
    // Un corte pasajero se reintenta solo en lecturas y PUT, que son idempotentes.
    // Un POST repetido podría duplicar el recurso: quien lo llama busca antes.
    let res: Response | null = null
    for (let attempt = 0; ; attempt++) {
      res = await send().catch(() => {
        if (method === 'POST' || attempt >= 2 || signal.aborted)
          throw new ControlError(`Sin respuesta de Apify en ${method} ${path.split('?')[0]}`, 502, NO_RESPONSE)
        return null
      })
      const transient = res === null || res.status === 429 || res.status >= 500
      if (!transient || method === 'POST' || attempt >= 2) break
      await new Promise((done) => setTimeout(done, 200 * 2 ** attempt))
    }
    if (!res) throw new ControlError(`Sin respuesta de Apify en ${method} ${path.split('?')[0]}`, 502, NO_RESPONSE)
    if (!res.ok) {
      // Del error de Apify solo se cita su tipo (un identificador), nunca el texto.
      const type = ((await res.json().catch(() => null)) as { error?: { type?: unknown } } | null)?.error?.type
      const detail = typeof type === 'string' && /^[a-z0-9-]{1,60}$/.test(type) ? `, ${type}` : ''
      throw new ControlError(`Apify respondió HTTP ${res.status}${detail} en ${method} ${path.split('?')[0]}`, 502, res.status)
    }
    return (await res.json()) as T
  }
}

export function createApifyControl(token: string, taskId: string, opts: { fetchImpl?: FetchLike; timeoutMs?: number } = {}): ApifyControl {
  const call = createApifyCall(token, opts)

  type RawSchedule = {
    id: string
    name?: string
    title?: string
    isEnabled?: boolean
    cronExpression?: string
    timezone?: string
    nextRunAt?: string | null
    actions?: Array<{ actorTaskId?: string; input?: Record<string, unknown> | null }>
  }

  async function listTaskSchedules(): Promise<TaskSchedule[]> {
    const list = await call<{ data?: { items?: Array<{ id: string }> } }>('/schedules?limit=1000')
    const ids = (list.data?.items ?? []).map((i) => i.id)
    const found: TaskSchedule[] = []
    // Un detalle que falle aborta todo: omitirlo haría creer que se pausó todo.
    for (let i = 0; i < ids.length; i += 10) {
      const details = await Promise.all(ids.slice(i, i + 10).map((id) => call<{ data: RawSchedule }>(`/schedules/${encodeURIComponent(id)}`)))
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
          actions: own.map((a) => ({ input: a.input && Object.keys(a.input).length > 0 ? a.input : null })),
        })
      }
    }
    return found
  }

  function refuseShared(schedules: TaskSchedule[]) {
    const shared = schedules.filter((s) => s.shared)
    if (shared.length > 0) {
      throw new ControlError(`El Schedule "${shared[0].name}" también ejecuta otras Tasks. No se modificó nada; ajústalo en Apify.`)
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
      // Se confirma leyendo: un 200 no garantiza el estado que se necesita.
      if (changed.length > 0 && (await listTaskSchedules()).some((s) => s.enabled !== enabled)) {
        throw new ControlError(`Apify no confirmó que el Schedule quedara ${enabled ? 'encendido' : 'en pausa'}.`, 502)
      }
      return { changed, total: all.length }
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

/**
 * Control estricto de todo lo que gasta. Bloquea, sin posibilidad de confirmar,
 * si se llegó al tope, si el consumo no se puede verificar o si el costo máximo
 * no cabe entero en lo que queda, descontando lo comprometido en corridas que
 * aún no aparecen en el consumo. En un horario, además, pide confirmación si las
 * corridas del resto del ciclo podrían no caber.
 */
export async function assertBudget(o: {
  limits: Limits
  control: Pick<ApifyControl, 'monthlyUsage'>
  volume: Volume
  usdPerPost: number
  /** Costo máximo de corridas lanzadas que siguen en curso. */
  committedUsd: number
  /** Solo para un horario. */
  schedule?: { intervalMinutes: number | null; confirmed: boolean }
}): Promise<{ leftUsd: number }> {
  const budget = evaluateBudget(o.limits, await o.control.monthlyUsage().catch(() => null))
  const blocked = launchBlockReason(o.limits, budget)
  if (blocked) throw new ControlError(blocked, 409, undefined, 'launch_blocked')
  const left = (remainingUsd(budget) ?? 0) - o.committedUsd
  const max = maxRunCostUsd(o.volume, o.usdPerPost) ?? 0
  if (max > left) {
    const pending = o.committedUsd > 0 ? ` (descontando ${usd(o.committedUsd)} de corridas en curso)` : ''
    throw new ControlError(
      `Puede costar hasta ${usd(max)} y solo quedan ${usd(Math.max(0, left))}${pending}. No se lanzó nada.`,
      409,
      undefined,
      'launch_blocked',
    )
  }
  if (o.schedule && !o.schedule.confirmed) {
    const warning = budgetWarning({ volume: o.volume, usdPerPost: o.usdPerPost, budget, intervalMinutes: o.schedule.intervalMinutes })
    if (warning) throw new ControlError(warning, 409, undefined, 'budget_warning')
  }
  return { leftUsd: left }
}

/**
 * Corte automático (opcional). Se llama tras cada webhook: pausa al llegar al
 * tope, si la SIGUIENTE corrida podría rebasarlo o si el consumo no se puede
 * verificar. Nunca reactiva nada y nunca lanza: devuelve el aviso, o null.
 */
export async function enforceBudget(limits: Limits, control: ApifyControl, nextRunUsd: number | null): Promise<string | null> {
  if (!limits.autoPause) return null
  const budget = evaluateBudget(limits, await control.monthlyUsage().catch(() => null))
  const unverified = budget.status === 'desconocido' || budget.status === 'invalido'
  const left = remainingUsd(budget) ?? 0
  if (!unverified && budget.status !== 'excedido' && (nextRunUsd === null || nextRunUsd <= left)) return null
  const why = unverified
    ? 'No se pudo verificar el consumo'
    : budget.status === 'excedido'
      ? 'Tope alcanzado'
      : `La siguiente corrida (hasta ${usd(nextRunUsd ?? 0)}) no cabe en lo que queda (${usd(left)})`
  try {
    const { changed } = await control.setEnabled(false)
    return changed.length > 0 ? `${why}: Schedule pausado` : null
  } catch (err) {
    return `${why}, pero NO se pudo pausar el Schedule: ${err instanceof Error ? err.message : 'error'}`
  }
}
