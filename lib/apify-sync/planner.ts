// Decide cada día qué grupos extraer, cuántas publicaciones pedir a cada uno y en
// qué lotes, para sacar el mayor número de propiedades útiles por dólar. Función
// pura: recibe estadísticas y presupuesto, devuelve el plan y el porqué.
import type { FbGroup } from './project.ts'

/** Rendimiento de un grupo en los últimos días (fb_group_performance). */
export interface GroupPerformance {
  group_key: string
  /** Pagadas. */
  extracted: number
  /** Únicas en todo el proyecto. */
  unique_posts: number
  repeated: number
  duplicates: number
  /** Repetidas de otro grupo de la lista. */
  cross_duplicates: number
  /** Aprobadas más borradores nuevos sin avisos. */
  useful: number
  demands: number
  zones: number
  freshness_hours: number | null
  /** Ritmo real de publicación del grupo. */
  posts_per_day: number | null
  last_run_at: string | null
  cost_usd: number | null
  /** Lo mismo que útiles y extraídas, pero lo reciente pesa más (mitad cada 14 días). */
  score_useful?: number
  score_extracted?: number
  /** Desglose de lo guardado (ver fb_post_outcomes). */
  approved?: number
  potential?: number
  recovered?: number
  doubtful?: number
  discarded?: number
  brand_new?: number
}

export interface GroupState extends GroupPerformance {
  group: FbGroup
  /** Desde cuándo falta cubrir, si quedó un hueco. */
  recovery_from: string | null
}

/**
 * explorando: aún sin datos suficientes. rindiendo: aporta. improductivo: casi
 * nada sirve. redundante: repite lo de otro grupo.
 */
export type Stage = 'explorando' | 'rindiendo' | 'improductivo' | 'redundante'

export interface Decision {
  group_key: string
  stage: Stage
  posts: number
  /** Publicaciones nuevas que se espera que haya. */
  expected: number
  /** Probabilidad estimada de que una publicación pagada acabe en propiedad útil. */
  yield: number
  /** Publica mucho más de lo que cabe en el presupuesto. */
  saturated: boolean
  why: string
}

export interface Batch {
  groups: string[]
  limit: number
  window: string
}

export interface PlanInput {
  now: number
  /** Disponible en el ciclo: ya descontado lo consumido y lo comprometido. */
  leftUsd: number
  cycleEnd: string | null
  usdPerPost: number
  explorationShare: number
  recoveryShare: number
  groups: GroupState[]
  /** Lo que ya se pidió hoy, por grupo: cuenta en el reparto y no se repite. */
  visited?: ReadonlyMap<string, number>
  /** Publicaciones del día fijadas al empezarlo: durante el día solo puede bajar. */
  maxPosts?: number
}

export interface DailyPlan {
  budget: { leftUsd: number; daysLeft: number; todayUsd: number; posts: number; exploration: number; recovery: number; estimatedUsd: number }
  decisions: Decision[]
  batches: Batch[]
}

const DAY = 86_400_000
/** Pedir menos no compensa el arranque de la corrida. */
export const CHUNK = 3
const MAX_PER_GROUP = 60
/** Tope diario aunque sobre crédito: lo que Gemini y la cola digieren con holgura. */
export const MAX_POSTS_PER_DAY = 200
/** Publicaciones únicas para dar por conocido un grupo. */
export const EXPLORATION_SAMPLE = 30
/** Margen para el costo de arranque y pequeñas diferencias de precio. */
const SAFETY = 0.95
/** Huecos más viejos no se persiguen: esas publicaciones ya perdieron valor. */
const RECOVERY_MAX_AGE = 2 * DAY
const PRIORITY_WEIGHT = { 1: 0.5, 2: 1, 3: 2 } as const
/** Ningún grupo pasa más tiempo sin una muestra, rinda lo que rinda: pudo haber cambiado. */
const WEAK_RETRY_DAYS = 7
/** La visita se anota al terminar la corrida: sin margen, «cada semana» sería cada ocho días. */
const DUE_DAYS = WEAK_RETRY_DAYS - 0.5

const usefulOf = (g: GroupPerformance) => g.score_useful ?? g.useful
const paidOf = (g: GroupPerformance) => g.score_extracted ?? g.extracted
const days = (iso: string | null, now: number, fallback: number) => (iso ? Math.max(0, (now - Date.parse(iso)) / DAY) : fallback)

function stageOf(s: GroupState, yieldRate: number): Stage {
  if (s.unique_posts < EXPLORATION_SAMPLE) return 'explorando'
  if (s.cross_duplicates / s.unique_posts > 0.4) return 'redundante'
  return s.unique_posts >= 60 && yieldRate < 0.05 ? 'improductivo' : 'rindiendo'
}

export function planDay(o: PlanInput): DailyPlan {
  const active = o.groups.filter((g) => g.group.status === 'active')
  const daysLeft = Math.max(1, Math.ceil(((o.cycleEnd ? Date.parse(o.cycleEnd) : o.now + 30 * DAY) - o.now) / DAY))
  // Reparto parejo de lo que queda: si se gastó de más, los días siguientes bajan solos.
  const todayUsd = Math.max(0, (o.leftUsd * SAFETY) / daysLeft)
  const visited = o.visited ?? new Map<string, number>()
  const spentPosts = [...visited.values()].reduce((n, p) => n + p, 0)
  const posts = Math.min(o.maxPosts ?? MAX_POSTS_PER_DAY, spentPosts + Math.floor(todayUsd / o.usdPerPost + 1e-9))

  // Con pocos datos, el rendimiento se acerca al promedio del proyecto.
  const totals = active.reduce((t, g) => ({ useful: t.useful + usefulOf(g), extracted: t.extracted + paidOf(g) }), { useful: 0, extracted: 0 })
  const average = totals.extracted >= 50 ? totals.useful / totals.extracted : 0.25
  const candidates = active.map((s) => {
    const rate = (usefulOf(s) + 10 * average) / (paidOf(s) + 10)
    const stage = stageOf(s, rate)
    const idle = days(s.last_run_at, o.now, 3)
    const gap = s.recovery_from ? o.now - Date.parse(s.recovery_from) : 0
    const recovering = gap > 0 && gap <= RECOVERY_MAX_AGE && stage === 'rindiendo'
    const span = Math.min(3, Math.max(0.25, recovering ? gap / DAY : idle))
    const expected = Math.max(CHUNK, Math.round((s.posts_per_day ?? 20) * span))
    const weak = stage === 'improductivo' || stage === 'redundante'
    return {
      s, rate, stage, idle, expected, recovering, weak,
      given: visited.get(s.group_key) ?? 0,
      closed: visited.has(s.group_key),
      // El máximo propio del grupo, si lo tiene, siempre se respeta.
      cap: Math.min(expected, s.group.results_limit ?? MAX_PER_GROUP, MAX_PER_GROUP, weak ? CHUNK : stage === 'explorando' ? 12 : Infinity),
      rests: weak && idle < DUE_DAYS,
      sample: false,
    }
  })
  type Candidate = (typeof candidates)[number]

  // Valor de pedir más a un grupo: baja conforme se agota lo nuevo (evita pagar
  // repetidas) y sube con los días sin visitarlo (nadie queda olvidado).
  const value = (c: Candidate) => c.rate * PRIORITY_WEIGHT[c.s.group.priority] * (1 + 0.25 * Math.min(c.idle, 14)) * Math.exp(-c.given / c.expected)
  let free = posts - spentPosts
  const spend = (reserve: number, eligible: (c: Candidate) => boolean): number => {
    let used = candidates.filter((c) => c.closed && eligible(c)).reduce((n, c) => n + c.given, 0)
    const pool = Math.max(reserve, used)
    for (;;) {
      const options = candidates.filter((c) => !c.rests && !c.closed && eligible(c) && c.given < c.cap)
      if (options.length === 0) return used
      const best = options.reduce((a, b) => (value(b) > value(a) ? b : a))
      const step = Math.min(CHUNK, best.cap - best.given)
      if (used + step > pool || step > free) return used
      best.given += step
      used += step
      free -= step
    }
  }
  // La reserva de cada fin que no se use pasa a los grupos que rinden.
  const share = (s: number) => (posts >= CHUNK ? Math.max(CHUNK, Math.round(posts * s)) : 0)
  const exploration = o.explorationShare > 0 ? spend(share(o.explorationShare), (c) => c.stage === 'explorando') : 0
  const recovery = o.recoveryShare > 0 ? spend(share(o.recoveryShare), (c) => c.recovering) : 0
  // Rotación semanal: nadie queda sin muestra. Primero los que rinden; de los que aportan
  // poco o repiten a otro, uno por día y solo si queda para algo más que esa prueba.
  let weakToday = candidates.some((c) => c.weak && c.given > 0)
  const due = candidates.filter((c) => c.stage !== 'explorando' && !c.closed && c.given === 0 && c.idle >= DUE_DAYS)
  for (const c of due.sort((a, b) => Number(a.weak) - Number(b.weak) || b.idle - a.idle)) {
    const step = Math.min(CHUNK, c.cap)
    if (step > free) break
    if (c.weak && (weakToday || posts < 2 * CHUNK)) continue
    weakToday ||= c.weak
    c.sample = true
    c.given = step
    free -= step
  }
  const productive = candidates.some((x) => x.stage === 'rindiendo')
  spend(posts, (c) => c.stage === 'rindiendo' || (c.stage === 'explorando' && !productive))
  // Más pruebas de grupos flojos solo con lo que los demás ya no aprovechan.
  spend(posts, (c) => c.weak)

  const decisions = candidates.map((c): Decision => {
    const pct = `${Math.round(c.rate * 100)}% útil`
    const saturated = c.stage === 'rindiendo' && c.expected > Math.max(c.given, CHUNK) * 2
    const why = c.closed
      ? 'ya se pidió hoy'
      : c.rests
      ? `${c.stage}: se vuelve a probar en ${Math.ceil(WEAK_RETRY_DAYS - c.idle)} días`
      : c.given === 0
        ? posts < CHUNK ? 'sin presupuesto hoy' : `hoy rinden más otros grupos (${pct})`
        : c.stage === 'explorando' ? 'muestra para conocerlo' : c.weak ? `${c.stage}: prueba semanal` : c.recovering ? `${pct}, con hueco por cubrir` : c.sample && c.given <= CHUNK ? `muestra semanal (${pct})` : pct
    return { group_key: c.s.group_key, stage: c.stage, posts: c.given, expected: c.expected, yield: Math.round(c.rate * 1000) / 1000, saturated, why }
  })

  // El Actor usa un máximo y una ventana por corrida: se juntan los que coinciden.
  const byShape = new Map<string, Batch>()
  for (const c of candidates.filter((x) => x.given > 0 && !x.closed).sort((a, b) => value(b) - value(a))) {
    // Un margen de 2 h sobre la última visita; lo ya visto no se vuelve a guardar.
    const hours = Math.min(72, Math.ceil(Math.max(6, (c.recovering ? (o.now - Date.parse(c.s.recovery_from as string)) / DAY : c.idle) * 24 + 2) / 6) * 6)
    const key = `${c.given}|${hours}`
    const batch = byShape.get(key) ?? { groups: [], limit: c.given, window: `${hours} hours` }
    batch.groups.push(c.s.group_key)
    byShape.set(key, batch)
  }
  const planned = candidates.reduce((n, c) => n + c.given, 0)
  return {
    budget: { leftUsd: o.leftUsd, daysLeft, todayUsd, posts, exploration, recovery, estimatedUsd: Math.round(planned * o.usdPerPost * 1000) / 1000 },
    decisions,
    batches: [...byShape.values()],
  }
}
