// El reparto diario: rendimiento, exploración, recuperación y presupuesto. Los
// casos "reales" usan lo medido del 8 al 10 de diciembre de 2026.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_POSTS_PER_DAY, planDay, type GroupState, type PlanInput } from '../lib/apify-sync/planner.ts'

const NOW = Date.parse('2026-12-29T15:00:00Z')
const DAY = 86_400_000
const ago = (d: number) => new Date(NOW - d * DAY).toISOString()
const g = (key: string, over: Partial<GroupState> & { priority?: 1 | 2 | 3; limit?: number; paused?: boolean } = {}): GroupState => ({
  group_key: key, extracted: 0, unique_posts: 0, repeated: 0, duplicates: 0, cross_duplicates: 0, useful: 0, demands: 0, zones: 0, freshness_hours: null,
  posts_per_day: null, last_run_at: null, cost_usd: null, recovery_from: null, ...over,
  group: { group_key: key, url: key, name: null, status: over.paused ? 'paused' : 'active', results_limit: over.limit ?? null, priority: over.priority ?? 2 },
})
const CASAS = g('casas', { extracted: 98, unique_posts: 98, useful: 46, posts_per_day: 70, last_run_at: ago(1) })
const SOLO = g('solo', { extracted: 557, unique_posts: 557, useful: 88, cross_duplicates: 7, posts_per_day: 530, last_run_at: ago(1) })
const plan = (groups: GroupState[], over: Partial<PlanInput> = {}) =>
  planDay({ now: NOW, leftUsd: 4, cycleEnd: new Date(NOW + 30 * DAY).toISOString(), usdPerPost: 0.007, explorationShare: 0.15, recoveryShare: 0.1, groups, ...over })
const got = (p: ReturnType<typeof plan>) => Object.fromEntries(p.decisions.map((d) => [d.group_key, d.posts]))

test('datos reales: el crédito va al grupo que rinde el triple, y el otro no se abandona', () => {
  const p = plan([CASAS, SOLO])
  assert.equal(p.budget.posts, 18)
  assert.ok(got(p).casas >= 15, JSON.stringify(got(p)))
  assert.equal(p.decisions.find((d) => d.group_key === 'solo')?.saturated, true)
  assert.equal(p.decisions.find((d) => d.group_key === 'solo')?.stage, 'rindiendo')
  // Tras varios días sin visita le llega su turno.
  assert.ok(got(plan([CASAS, { ...SOLO, last_run_at: ago(10) }])).solo >= 3)
})

test('nunca se planea más de lo que toca al día ni de lo que queda', () => {
  for (const leftUsd of [0, 0.01, 0.2, 1, 4, 50, 5000])
    for (const n of [0, 1, 2, 7, 40])
      for (const d of [0.5, 3, 30]) {
        const groups = Array.from({ length: n }, (_, i) => g(`x${i}`, i % 3 ? { extracted: 50 + i, unique_posts: 50 + i, useful: i, posts_per_day: 5 + i * 9, last_run_at: ago(i % 5) } : {}))
        const p = plan(groups, { leftUsd, cycleEnd: new Date(NOW + d * DAY).toISOString() })
        const total = p.decisions.reduce((s, x) => s + x.posts, 0)
        assert.ok(total <= p.budget.posts && total <= MAX_POSTS_PER_DAY)
        assert.ok(total * 0.007 <= leftUsd / Math.max(1, Math.ceil(d)) + 1e-9, `${total} con $${leftUsd}`)
        assert.equal(p.batches.reduce((s, b) => s + b.groups.length * b.limit, 0), total, 'los lotes suman lo decidido')
        assert.equal(new Set(p.batches.flatMap((b) => b.groups)).size, p.batches.flatMap((b) => b.groups).length, 'cada grupo, una vez')
      }
})

test('gastar de más baja la actividad de los días siguientes; sin crédito se detiene', () => {
  const half = { cycleEnd: new Date(NOW + 15 * DAY).toISOString() }
  assert.equal(plan([CASAS], { ...half, leftUsd: 2 }).budget.posts, 18) // al ritmo previsto
  assert.equal(plan([CASAS], { ...half, leftUsd: 1 }).budget.posts, 9) // consumo por encima
  const none = plan([CASAS], { leftUsd: 0 })
  assert.deepEqual([none.batches, none.decisions[0].why], [[], 'sin presupuesto hoy'])
})

test('exploración: los grupos nuevos solo usan su parte, hasta tener datos', () => {
  const fresh = Array.from({ length: 8 }, (_, i) => g(`nuevo${i}`))
  const p = plan([CASAS, ...fresh], { leftUsd: 12 })
  const explored = p.decisions.filter((d) => d.stage === 'explorando').reduce((n, d) => n + d.posts, 0)
  assert.ok(explored > 0 && explored <= Math.round(p.budget.posts * 0.15), `${explored} de ${p.budget.posts}`)
  // Si todos son nuevos no hay con quién comparar: se usa todo en conocerlos.
  assert.ok(plan(fresh).decisions.filter((d) => d.posts > 0).length >= 5)
})

test('prioridad: alta recibe más, baja recibe menos, a igual rendimiento', () => {
  const same = { extracted: 100, unique_posts: 100, useful: 30, posts_per_day: 40, last_run_at: ago(1) }
  const r = got(plan([g('alta', { ...same, priority: 3 }), g('normal', same), g('baja', { ...same, priority: 1 })], { leftUsd: 12 }))
  assert.ok(r.alta > r.normal && r.normal > r.baja, JSON.stringify(r))
})

test('improductivos y redundantes: descansan y se prueban cada semana', () => {
  const bad = { extracted: 200, unique_posts: 200, useful: 1, posts_per_day: 50 }
  const twin = { extracted: 100, unique_posts: 100, useful: 30, cross_duplicates: 60, posts_per_day: 50 }
  const p = plan([CASAS, g('malo', { ...bad, last_run_at: ago(2) }), g('copia', { ...twin, last_run_at: ago(2) })])
  assert.deepEqual(p.decisions.slice(1).map((d) => [d.stage, d.posts]), [['improductivo', 0], ['redundante', 0]])
  const later = plan([g('malo', { ...bad, last_run_at: ago(8) })])
  assert.deepEqual([later.decisions[0].posts, later.decisions[0].why], [3, 'improductivo: prueba semanal'])
})

test('no se piden más publicaciones que las que puede haber: evita pagar repetidas', () => {
  const quiet = g('tranquilo', { extracted: 60, unique_posts: 60, useful: 40, posts_per_day: 5, last_run_at: ago(1) })
  const p = plan([quiet], { leftUsd: 20 })
  assert.equal(p.decisions[0].posts, 5)
  assert.ok(got(plan([{ ...quiet, last_run_at: ago(3) }], { leftUsd: 20 })).tranquilo >= 15, 'tras tres días hay más que traer')
})

test('hueco reciente: se cubre primero y la ventana llega hasta él; uno viejo no se persigue', () => {
  const p = plan([CASAS, { ...SOLO, recovery_from: ago(1.5) }], { leftUsd: 12 })
  assert.ok(got(p).solo >= 3)
  assert.equal(p.batches.find((b) => b.groups.includes('solo'))?.window, '42 hours')
  assert.equal(got(plan([CASAS, { ...SOLO, recovery_from: ago(9) }])).solo, 0)
})

test('se respetan el máximo propio y la pausa; el mismo máximo y ventana van en un lote', () => {
  const p = plan([g('a', { limit: 4, extracted: 50, unique_posts: 50, useful: 20, posts_per_day: 40, last_run_at: ago(1) }), { ...CASAS, group: { ...CASAS.group, status: 'paused' } }], { leftUsd: 12 })
  assert.deepEqual(got(p), { a: 4 })
  const same = { extracted: 60, unique_posts: 60, useful: 20, posts_per_day: 9, last_run_at: ago(1) }
  assert.deepEqual(plan([g('a', same), g('b', same)], { leftUsd: 30 }).batches.map((b) => [b.groups, b.limit, b.window]), [[['a', 'b'], 9, '30 hours']])
})

test('simulación de 30 días: el planificador supera al reparto parejo con el mismo crédito', () => {
  // Mundo simulado con el rendimiento medido y tres grupos nuevos de calidad desconocida.
  const truth: Record<string, { rate: number; perDay: number }> = { casas: { rate: 0.47, perDay: 60 }, solo: { rate: 0.158, perDay: 526 }, bueno: { rate: 0.4, perDay: 15 }, malo: { rate: 0.01, perDay: 100 }, medio: { rate: 0.2, perDay: 30 } }
  const simulate = (keys: string[], adaptive: boolean) => {
    let left = 4
    let useful = 0
    const st = new Map(keys.map((k) => [k, k === 'casas' ? { ...CASAS } : k === 'solo' ? { ...SOLO } : g(k)]))
    for (let day = 0; day < 30; day++) {
      const now = NOW + day * DAY
      const p = planDay({ now, leftUsd: left, cycleEnd: new Date(NOW + 30 * DAY).toISOString(), usdPerPost: 0.007, explorationShare: 0.15, recoveryShare: 0.1, groups: [...st.values()] })
      const each = Math.floor(p.budget.posts / keys.length)
      for (const k of keys) {
        const n = adaptive ? (p.decisions.find((d) => d.group_key === k)?.posts ?? 0) : each
        if (n === 0) continue
        const s = st.get(k) as GroupState
        const available = truth[k].perDay * Math.min(3, s.last_run_at ? (now - Date.parse(s.last_run_at)) / DAY : 1)
        const fresh = Math.min(n, available)
        const won = fresh * truth[k].rate
        useful += won
        left -= n * 0.007
        Object.assign(s, { extracted: s.extracted + n, unique_posts: s.unique_posts + fresh, useful: s.useful + won, posts_per_day: truth[k].perDay, last_run_at: new Date(now).toISOString() })
      }
      assert.ok(left >= 0)
    }
    return { useful: Math.round(useful), left }
  }
  const out = { hoy: simulate(['casas', 'solo'], false), plan: simulate(['casas', 'solo'], true), cincoParejo: simulate(Object.keys(truth), false), cincoPlan: simulate(Object.keys(truth), true) }
  console.log(JSON.stringify(out))
  assert.ok(out.plan.useful > out.hoy.useful * 1.3)
  assert.ok(out.cincoPlan.useful > out.cincoParejo.useful * 1.3)
})

test('a medio día: lo ya pedido se respeta, no se repite y el resto va a los demás', () => {
  const p = plan([CASAS, SOLO], { visited: new Map([['casas', 3]]), maxPosts: 18 })
  assert.equal(got(p).casas, 3, 'no recibe más hoy')
  assert.deepEqual(p.batches.map((b) => b.groups), [['solo']])
  assert.ok(got(p).solo >= 12, 'lo que queda del día se aprovecha')
  assert.ok(got(p).casas + got(p).solo <= 18)
})

test('un grupo que rinde menos no se abandona: al menos una muestra por semana', () => {
  const idle = (n: number) => got(plan([{ ...CASAS, last_run_at: ago(1) }, { ...SOLO, last_run_at: ago(n) }], { leftUsd: 3.8 })).solo
  assert.equal(idle(2), 0, 'recién visto, compite por rendimiento')
  assert.equal(idle(7), 3)
  assert.equal(got(plan([{ ...CASAS, last_run_at: ago(1) }, { ...SOLO, last_run_at: ago(9) }], { leftUsd: 0.1 })).solo, 0, 'nunca por encima del presupuesto')
})

const WEAK = g('flojo', { extracted: 100, unique_posts: 100, useful: 0, posts_per_day: 50 })
const COPY = g('copia', { extracted: 100, unique_posts: 100, useful: 20, cross_duplicates: 60, posts_per_day: 50 })
test('rotación semanal: los improductivos y redundantes también se vuelven a probar', () => {
  const day = (idle: number, over: Partial<PlanInput> = {}) => plan([{ ...CASAS }, { ...WEAK, last_run_at: ago(idle) }], { leftUsd: 3.8, ...over })
  assert.equal(got(day(6)).flojo, 0)
  assert.equal(got(day(6.9)).flojo, 3, 'la visita se anota al terminar la corrida: a la semana ya toca')
  assert.match(day(6.9).decisions[1].why, /improductivo: prueba semanal/)
  assert.ok(got(day(6.9)).casas >= 12, 'el resto sigue en el que rinde')
  assert.equal(got(day(30, { leftUsd: 0.9 })).flojo, 0, 'con presupuesto para una sola muestra, no')
  assert.equal(got(plan([CASAS, { ...COPY, last_run_at: ago(8) }], { leftUsd: 3.8 })).copia, 3)
})
test('varios grupos flojos se turnan: uno por día, y antes va el que rinde', () => {
  const st = [{ ...CASAS }, { ...SOLO, last_run_at: ago(8) }, ...[9, 12, 10].map((d, i) => ({ ...(i ? WEAK : COPY), group_key: `w${i}`, group: { ...WEAK.group, group_key: `w${i}` }, last_run_at: ago(d) }))]
  const p = plan(st, { leftUsd: 3.8 })
  assert.deepEqual([got(p).solo, got(p).w0, got(p).w1, got(p).w2], [3, 0, 3, 0], 'el que más lleva esperando')
  const visits: Record<string, number> = {}
  for (let d = 0; d < 7; d++) {
    const now = NOW + d * DAY
    const q = plan(st, { leftUsd: 3.8, now, cycleEnd: new Date(now + 30 * DAY).toISOString() })
    assert.ok(q.decisions.filter((x) => x.group_key.startsWith('w') && x.posts > 0).length <= 1)
    assert.ok(q.decisions.reduce((n, x) => n + x.posts, 0) <= q.budget.posts)
    for (const x of q.decisions) if (x.posts > 0) { visits[x.group_key] = (visits[x.group_key] ?? 0) + 1; (st.find((s) => s.group_key === x.group_key) as GroupState).last_run_at = new Date(now + 600_000).toISOString() }
  }
  assert.deepEqual([visits.w0, visits.w1, visits.w2], [1, 1, 1], 'en siete días pasan todos')
})
test('la prueba semanal no se paga dos veces el mismo día', () => {
  const p = plan([CASAS, { ...WEAK, last_run_at: ago(8) }, { ...COPY, last_run_at: ago(8) }], { leftUsd: 3.8, visited: new Map([['flojo', 3]]), maxPosts: 18 })
  assert.deepEqual([got(p).flojo, got(p).copia], [3, 0])
})
test('si solo caben dos muestras, son para los que rinden', () => {
  const p = plan([{ ...SOLO, last_run_at: ago(8) }, { ...CASAS, last_run_at: ago(8) }, { ...WEAK, last_run_at: ago(13) }], { leftUsd: 1.5 })
  assert.deepEqual([p.budget.posts >= 6 && p.budget.posts < 9, got(p).solo, got(p).casas, got(p).flojo], [true, 3, 3, 0])
})
