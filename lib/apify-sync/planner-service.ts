// Ejecuta el plan del día, lote por lote. Lo llama el reloj de Supabase cada hora
// y el webhook al terminar cada corrida. Se puede interrumpir en cualquier punto:
// el avance se lee de las solicitudes registradas, y la base impide pagar dos
// veces el mismo lote.
import type { AccountStore, ApifyAccount } from './accounts.ts'
import { ControlError, createApifyControl, evaluateBudget, launchBlockReason, remainingUsd } from './control.ts'
import { launchInputs, readyAccount, type LaunchDeps } from './launch.ts'
import { withOpsLock } from './ops-lock.ts'
import { planDay, type Batch, type DailyPlan, type GroupState } from './planner.ts'
import type { Project, RunInput } from './project.ts'

export interface PlanRow {
  id: string
  plan_date: string
  status: 'running' | 'done' | 'stopped' | 'skipped'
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
  /** Avance de cada lote ya pedido. */
  planRequests(planId: string): Promise<Array<{ batch: number; finished: boolean; created_at: string }>>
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

/** Si el webhook de un lote no llega en este tiempo, se sigue con el siguiente. */
const BATCH_TIMEOUT_MS = 90 * 60_000

export function localDate(now: number, timezone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) }
}

/** Lo que se decidiría ahora mismo. No guarda ni lanza nada. */
export async function draftPlan(deps: PlannerDeps, project: Project, account: ApifyAccount, now: number): Promise<{ plan: DailyPlan } | { blocked: string; transient: boolean }> {
  const taskId = await deps.resolveTaskId(account)
  const usage = await createApifyControl(account.token, taskId, { fetchImpl: deps.fetchImpl }).monthlyUsage().catch(() => null)
  const budget = evaluateBudget(account.limits, usage)
  const blocked = launchBlockReason(account.limits, budget)
  if (blocked) return { blocked, transient: budget.status === 'desconocido' }
  const [committed, price, performance, gaps] = await Promise.all([deps.requests.committedUsd(account.id), deps.usdPerPost(), deps.store.performance(30), deps.plans.gaps()])
  const empty = { extracted: 0, unique_posts: 0, repeated: 0, duplicates: 0, cross_duplicates: 0, useful: 0, demands: 0, zones: 0, freshness_hours: null, posts_per_day: null, last_run_at: null, cost_usd: null }
  const groups = project.groups.map((group): GroupState => ({
    ...empty,
    ...performance.find((p) => p.group_key === group.group_key),
    group_key: group.group_key,
    group,
    recovery_from: gaps.get(group.group_key) ?? null,
  }))
  return {
    plan: planDay({
      now,
      leftUsd: Math.max(0, (remainingUsd(budget) ?? 0) - committed),
      cycleEnd: usage?.cycleEnd ?? null,
      usdPerPost: price + project.config.overhead_usd_per_post,
      explorationShare: project.config.exploration_share,
      recoveryShare: project.config.recovery_share,
      groups,
    }),
  }
}

/** Un paso: crea el plan de hoy si falta, o lanza el siguiente lote si el anterior terminó. */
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

    let plan = await deps.plans.plan(date)
    if (!plan) {
      const draft = await draftPlan(deps, project, account, now)
      // No se guarda: si el ciclo se renueva hoy mismo, el plan sale más tarde.
      if ('blocked' in draft) return { state: draft.transient ? 'sin_verificar' : 'detenido', detail: draft.blocked }
      if (draft.plan.batches.length === 0) {
        const none = !project.groups.some((g) => g.status === 'active')
        if (!none && draft.plan.budget.posts < 3) return { state: 'detenido', detail: 'Lo que queda del ciclo no alcanza para una muestra hoy.' }
        await deps.plans.createPlan({ plan_date: date, account_id: account.id, status: 'skipped', ...draft.plan, reason: none ? 'No hay grupos activos.' : 'Hoy no hay nada que valga la pena extraer.' })
        return { state: 'sin_grupos' }
      }
      plan = await deps.plans.createPlan({ plan_date: date, account_id: account.id, status: 'running', ...draft.plan, reason: null })
      if (!plan) return { state: 'esperando' }
    }
    if (plan.status !== 'running') return { state: 'terminado' }

    const requests = await deps.plans.planRequests(plan.id)
    if (requests.some((r) => !r.finished && now - Date.parse(r.created_at) < BATCH_TIMEOUT_MS)) return { state: 'esperando' }
    for (let i = 0; i < plan.batches.length; i++) {
      if (requests.some((r) => r.batch === i)) continue
      const batch = plan.batches[i]
      // Un grupo pausado o eliminado después de planear ya no se extrae.
      const urls = batch.groups.flatMap((k) => project.groups.find((g) => g.group_key === k && g.status === 'active')?.url ?? [])
      if (urls.length === 0) continue
      const input: RunInput = { ...project.config.input, viewOption: 'CHRONOLOGICAL', startUrls: urls.map((url) => ({ url })), resultsLimit: batch.limit, onlyPostsNewerThan: batch.window }
      try {
        await launchInputs(deps, account, [input], { kind: 'scheduled', plan: { id: plan.id, batch: i } })
        return { state: 'lanzado', detail: `lote ${i + 1} de ${plan.batches.length}` }
      } catch (err) {
        const code = err instanceof ControlError ? err.code : undefined
        const detail = err instanceof Error ? err.message : 'error'
        if (code === 'launch_blocked') {
          await deps.plans.finishPlan(plan.id, 'stopped', detail)
          return { state: 'detenido', detail }
        }
        // Consumo sin verificar, webhook caído, Apify con error: se reintenta en la
        // próxima hora. Si el lote llegó a registrarse, ya no se repite.
        return { state: 'sin_verificar', detail }
      }
    }
    await deps.plans.finishPlan(plan.id, 'done', null)
    return { state: 'terminado' }
  })
}
