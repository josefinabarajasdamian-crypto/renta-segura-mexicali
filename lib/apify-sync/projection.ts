// Cómo se gastaría lo que queda del ciclo. Repite el mismo reparto día por día con un
// solo saldo para todos: los grupos se proyectan juntos, así que su suma siempre cabe.
import { planDay, type GroupState, type PlanInput } from './planner.ts'

export interface Projection {
  days: number
  posts: number
  usd: number
  /** Lo que sobra al terminar. */
  leftUsd: number
  groups: Array<{ group_key: string; posts: number; useful: number }>
}

const DAY = 86_400_000
const DECAY = 0.5 ** (1 / 14)

/** Supone que cada grupo sigue rindiendo lo mismo; uno sin datos, el promedio. `rates` lo cambia. */
export function projectCycle(input: PlanInput, rates: Record<string, number> = {}): Projection {
  const groups: GroupState[] = input.groups.map((g) => ({ ...g }))
  const first = planDay(input)
  const rate = new Map(first.decisions.map((d) => [d.group_key, rates[d.group_key] ?? d.yield]))
  const total = new Map<string, number>()
  let left = input.leftUsd
  for (let day = 0; day < first.budget.daysLeft; day++) {
    const now = input.now + day * DAY
    // Lo pedido hoy solo cuenta para hoy.
    const plan = day === 0 ? first : planDay({ ...input, now, leftUsd: left, groups, visited: undefined, maxPosts: undefined })
    for (const g of groups) {
      const planned = plan.decisions.find((d) => d.group_key === g.group_key)?.posts ?? 0
      const paid = day === 0 ? planned - (input.visited?.get(g.group_key) ?? 0) : planned
      g.score_useful = (g.score_useful ?? g.useful) * DECAY
      g.score_extracted = (g.score_extracted ?? g.extracted) * DECAY
      if (paid <= 0) continue
      const useful = paid * (rate.get(g.group_key) ?? 0)
      g.extracted += paid
      g.unique_posts += paid
      g.useful += useful
      g.score_useful += useful
      g.score_extracted += paid
      g.last_run_at = new Date(now).toISOString()
      g.recovery_from = null
      left -= paid * input.usdPerPost
      total.set(g.group_key, (total.get(g.group_key) ?? 0) + paid)
    }
  }
  const posts = [...total.values()].reduce((a, b) => a + b, 0)
  return {
    days: first.budget.daysLeft,
    posts,
    usd: posts * input.usdPerPost,
    leftUsd: left,
    groups: first.decisions.map((d) => ({ group_key: d.group_key, posts: total.get(d.group_key) ?? 0, useful: Math.round((total.get(d.group_key) ?? 0) * (rate.get(d.group_key) ?? 0)) })),
  }
}
