// Ejecuta el plan del día, lote por lote. Lo llama el reloj de Supabase cada hora
// y el webhook al terminar cada corrida. Se puede interrumpir en cualquier punto:
// el avance se lee de las solicitudes registradas, y la base impide pagar dos
// veces el mismo lote o lanzar algo con la extracción en pausa.
import type { AccountStore, ApifyAccount } from './accounts.ts'
import { createApifyControl, evaluateBudget, launchBlockReason, remainingUsd } from './control.ts'
import { auditedUsage, launchInputs, readyAccount, type LaunchDeps } from './launch.ts'
import { withOpsLock } from './ops-lock.ts'
import { CHUNK, planDay, type Batch, type DailyPlan, type GroupState, type PlanInput } from './planner.ts'
import type { Project, RunInput } from './project.ts'

export interface PlanRow {
  id: string
  plan_date: string
  status: 'running' | 'done' | 'stopped'
  budget: DailyPlan['budget']
  decisions: DailyPlan['decisions']
  batches: Batch[]
  reason: string | null
}

export interface PlanStore {
  plan(date: string): Promise<PlanRow | null>
  /** Null si otro proceso lo creó antes. */
  createPlan(p: Omit<PlanRow, 'id'> & { account_id: string | null }): Promise<PlanRow | null>
  finishPlan(id: string, status: 'done' | 'stopped', reason: string | null): Promise<void>
  savePlan(id: string, patch: Pick<PlanRow, 'budget' | 'decisions' | 'batches'>): Promise<void>
  /** Avance de cada lote ya pedido. `started` false = Apify lo rechazó. */
  planRequests(planId: string): Promise<Array<{ batch: number; finished: boolean; started: boolean; created_at: string }>>
  /** Huecos pendientes por grupo. */
  gaps(): Promise<Map<string, string>>
}

export interface PlannerDeps extends LaunchDeps {
  store: AccountStore
  plans: PlanStore
  project: () => Promise<Project>
  assertDeliverable: (a: ApifyAccount) => Promise<void>
}

export type StepResult = { state: 'apagado' | 'temprano' | 'sin_grupos' | 'esperando' | 'lanzado' | 'terminado' | 'detenido' | 'sin_verificar'; detail?: string }

/** Memoria del aprendizaje: lo reciente pesa más, pero lo aprendido no se olvida en un mes. */
const LEARNING_DAYS = 90
/** Si el webhook de un lote no llega en este tiempo, se sigue con el siguiente. */
const BATCH_TIMEOUT_MS = 90 * 60_000

export function localDate(now: number, timezone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
}

type Draft = { plan: DailyPlan; /** Con qué se calculó: sirve para proyectar el resto del ciclo. */ input: PlanInput; /** Hay trabajo, pero su dinero sigue reservado. */ waiting: boolean } | { blocked: string; transient: boolean }

/** Lo que se decidiría ahora mismo. No guarda ni lanza nada. */
export async function draftPlan(deps: PlannerDeps, project: Project, account: ApifyAccount, now: number, today: Pick<PlanInput, 'visited' | 'maxPosts'> = {}): Promise<Draft> {
  const usage = await auditedUsage(deps, account, await deps.resolveTaskId(account))
  const budget = evaluateBudget(account.limits, usage)
  const blocked = launchBlockReason(account.limits, budget)
  if (blocked) return { blocked, transient: budget.status === 'desconocido' }
  // Después de conciliar: lo que siga reservado no se puede volver a gastar.
  const [reserved, price, performance, gaps] = await Promise.all([deps.requests.committedUsd(account.id), deps.usdPerPost(), deps.store.performance(LEARNING_DAYS), deps.plans.gaps()])
  const empty = { extracted: 0, unique_posts: 0, repeated: 0, duplicates: 0, cross_duplicates: 0, useful: 0, demands: 0, zones: 0, freshness_hours: null, posts_per_day: null, last_run_at: null, cost_usd: null }
  const groups = project.groups.map((group): GroupState => ({
    ...empty,
    ...performance.find((p) => p.group_key === group.group_key),
    group_key: group.group_key,
    group,
    recovery_from: gaps.get(group.group_key) ?? null,
  }))
  const left = remainingUsd(budget) ?? 0
  const inputFor = (leftUsd: number): PlanInput => ({
      now,
      leftUsd,
      cycleEnd: usage?.cycleEnd ?? null,
      usdPerPost: price + project.config.overhead_usd_per_post,
      explorationShare: project.config.exploration_share,
      recoveryShare: project.config.recovery_share,
      groups,
      ...today,
    })
  const plan = (leftUsd: number) => planDay(inputFor(leftUsd))
  const input = inputFor(Math.max(0, left - reserved))
  const result = planDay(input)
  return { plan: result, input, waiting: result.batches.length === 0 && reserved > 0 && plan(left).batches.length > 0 }
}

/**
 * Un paso: si no hay un lote en curso, decide el siguiente con los grupos, los
 * límites y el saldo de este momento, y lo lanza. Lo planeado antes solo fija el
 * máximo del día y qué grupos ya se visitaron.
 */
export async function plannerStep(deps: PlannerDeps, now = Date.now()): Promise<StepResult> {
  return withOpsLock(deps.lock, async () => {
    const project = await deps.project()
    if (!project.config.planner_enabled) return { state: 'apagado' }
    const { date, hour } = localDate(now, project.config.timezone)
    if (hour < project.config.run_hour) return { state: 'temprano' }
    const account = await readyAccount(deps)

    // Un solo planificador: si alguien encendió un horario en Apify, se apaga antes
    // de gastar. Si no se puede confirmar, hoy no se lanza por aquí.
    const control = createApifyControl(account.token, await deps.resolveTaskId(account), { fetchImpl: deps.fetchImpl })
    if ((await control.listTaskSchedules()).some((s) => s.enabled)) await control.setEnabled(false)

    const saved = await deps.plans.plan(date)
    if (saved && saved.status !== 'running') return { state: 'terminado' }
    const requests = saved ? await deps.plans.planRequests(saved.id) : []
    if (requests.some((r) => !r.finished && now - Date.parse(r.created_at) < BATCH_TIMEOUT_MS)) return { state: 'esperando' }

    const visited = new Map<string, number>()
    for (const r of requests) {
      const b = saved?.batches[r.batch]
      for (const key of b?.groups ?? []) visited.set(key, r.started ? (b as Batch).limit : 0)
    }
    const draft = await draftPlan(deps, project, account, now, { visited, maxPosts: saved?.budget.posts })
    if ('blocked' in draft) {
      if (draft.transient) return { state: 'sin_verificar', detail: draft.blocked }
      if (saved) await deps.plans.finishPlan(saved.id, 'stopped', draft.blocked)
      return { state: 'detenido', detail: draft.blocked }
    }
    if (draft.waiting) return { state: 'esperando', detail: 'El saldo está reservado hasta que Apify confirme el costo de las corridas anteriores.' }
    const [next] = draft.plan.batches
    if (!next) {
      if (saved) {
        const spent = [...visited.values()].reduce((a, b) => a + b, 0)
        const short = saved.budget.posts - spent >= CHUNK && draft.plan.budget.posts - spent < CHUNK
        const reason = short ? 'El saldo disponible ya no alcanza para más hoy.' : null
        await deps.plans.finishPlan(saved.id, short ? 'stopped' : 'done', reason)
        return reason ? { state: 'detenido', detail: reason } : { state: 'terminado' }
      }
      // Sin guardar nada: si hoy se agrega un grupo o se renueva el ciclo, el plan sale.
      if (draft.plan.budget.posts < CHUNK) return { state: 'detenido', detail: 'Lo que queda del ciclo no alcanza para una muestra hoy.' }
      return { state: 'sin_grupos' }
    }

    const n = requests.reduce((max, r) => Math.max(max, r.batch + 1), 0)
    const patch = {
      // El máximo del día queda fijo; el resto refleja la última decisión.
      budget: { ...draft.plan.budget, posts: saved?.budget.posts ?? draft.plan.budget.posts },
      // Lo ya pedido conserva el motivo con que se decidió: es la bitácora del día.
      decisions: draft.plan.decisions.map((d) => (visited.has(d.group_key) && saved?.decisions.find((x) => x.group_key === d.group_key)) || d),
      batches: [...(saved?.batches.slice(0, n) ?? []), next],
    }
    const plan = saved ?? (await deps.plans.createPlan({ plan_date: date, account_id: account.id, status: 'running', reason: null, ...patch }))
    if (!plan) return { state: 'esperando' }
    if (saved) await deps.plans.savePlan(plan.id, patch)

    const urls = next.groups.flatMap((k) => project.groups.find((g) => g.group_key === k)?.url ?? [])
    const input: RunInput = { ...project.config.input, viewOption: 'CHRONOLOGICAL', startUrls: urls.map((url) => ({ url })), resultsLimit: next.limit, onlyPostsNewerThan: next.window }
    try {
      await launchInputs(deps, account, [input], { kind: 'scheduled', plan: { id: plan.id, batch: n } })
      return { state: 'lanzado', detail: `lote ${n + 1}: ${next.groups.length} grupo(s), hasta ${next.limit} publicaciones cada uno` }
    } catch (err) {
      // Consumo sin verificar, webhook caído, pausa recién pedida, Apify con error: se
      // reintenta en la próxima hora. Si el lote llegó a registrarse, no se repite.
      return { state: 'sin_verificar', detail: err instanceof Error ? err.message : 'error' }
    }
  })
}
