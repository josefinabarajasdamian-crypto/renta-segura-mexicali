// Resultados de la operación diaria: une lo que decidió el planificador con lo que cada
// corrida acabó dando. Solo lee lo que ya se guarda.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Decision } from './planner.ts'

/** extraction_run_results: una fila por corrida y grupo. */
export interface RunResult {
  day: string
  run_id: string
  started_at: string
  kind: string
  status: string
  plan_date: string | null
  group_key: string | null
  extracted: number
  new_posts: number
  repeated: number
  duplicates: number
  cross_duplicates: number
  approved: number
  potential: number
  doubtful: number
  discarded: number
  brand_new: number
  demands: number
  undecided: number
  freshness_hours: number | null
  cost_usd: number | null
}
export interface PlanLog { plan_date: string; status: string; reason: string | null; decisions: Decision[] }
export interface TickLog { day: string; state: string; detail: string | null }

export interface Totals {
  posts: number
  /** Null mientras falte el costo de alguna corrida. */
  usd: number | null
  /** Aprobadas más borradores nuevos sin avisos. */
  useful: number
  approved: number
  /** Por revisar con avisos: todavía no cuentan. */
  doubtful: number
  brandNew: number
  usdPerUseful: number | null
  freshnessHours: number | null
  repeated: number
  crossDuplicates: number
}
export interface DayResult {
  day: string
  plan: PlanLog | null
  /** Por qué no hubo extracción, si no la hubo. */
  note: string | null
  runs: RunResult[]
  totals: Totals
}

export function totalsOf(runs: RunResult[]): Totals {
  const sum = (pick: (r: RunResult) => number) => runs.reduce((n, r) => n + pick(r), 0)
  const useful = sum((r) => r.approved + r.potential)
  const usd = runs.some((r) => r.cost_usd === null) ? null : sum((r) => r.cost_usd ?? 0)
  const timed = runs.filter((r) => r.freshness_hours !== null && r.approved + r.potential > 0)
  const weight = timed.reduce((n, r) => n + r.approved + r.potential, 0)
  return {
    posts: sum((r) => r.extracted),
    usd,
    useful,
    approved: sum((r) => r.approved),
    doubtful: sum((r) => r.doubtful),
    brandNew: sum((r) => r.brand_new),
    usdPerUseful: usd !== null && useful > 0 ? usd / useful : null,
    freshnessHours: weight > 0 ? Math.round((timed.reduce((n, r) => n + (r.freshness_hours as number) * (r.approved + r.potential), 0) / weight) * 10) / 10 : null,
    repeated: sum((r) => r.repeated + r.duplicates),
    crossDuplicates: sum((r) => r.cross_duplicates),
  }
}

export function dailyResults(runs: RunResult[], plans: PlanLog[], ticks: TickLog[]): { days: DayResult[]; totals: Totals } {
  // Una corrida del plan pertenece a su plan aunque termine pasada la medianoche.
  const dayOf = (r: RunResult) => r.plan_date ?? r.day
  const days = [...new Set([...runs.map(dayOf), ...plans.map((p) => p.plan_date), ...ticks.map((t) => t.day)])].sort().reverse()
  return {
    totals: totalsOf(runs),
    days: days.map((day) => {
      const own = runs.filter((r) => dayOf(r) === day)
      const plan = plans.find((p) => p.plan_date === day) ?? null
      const last = ticks.filter((t) => t.day === day && t.detail).at(-1)
      return { day, plan, note: plan?.reason ?? (own.length === 0 ? (last?.detail ?? null) : null), runs: own, totals: totalsOf(own) }
    }),
  }
}

export async function loadResults(admin: SupabaseClient, days: number, timezone: string) {
  const local = (at: string | number) => new Date(at).toLocaleDateString('en-CA', { timeZone: timezone })
  const since = local(Date.now() - (days - 1) * 86_400_000)
  const [runs, plans, ticks] = await Promise.all([
    admin.rpc('extraction_run_results', { p_days: days }),
    admin.from('extraction_plans').select('plan_date, status, reason, decisions').gte('plan_date', since).order('plan_date'),
    admin.from('extraction_ticks').select('created_at, result').eq('purpose', 'trabajo').not('result', 'is', null).gte('created_at', new Date(Date.now() - days * 86_400_000).toISOString()).order('created_at'),
  ])
  for (const r of [runs, plans, ticks]) if (r.error) throw new Error(r.error.message)
  return dailyResults(
    (runs.data ?? []) as RunResult[],
    (plans.data ?? []) as unknown as PlanLog[],
    ((ticks.data ?? []) as Array<{ created_at: string; result: { state: string; detail?: string } }>).map((t) => ({ day: local(t.created_at), state: t.result.state, detail: t.result.detail ?? null })).filter((t) => t.day >= since),
  )
}
