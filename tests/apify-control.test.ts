// Pausa, frecuencia y tope de consumo contra un Apify simulado en memoria.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  budgetWarning, checkBudget, createApifyControl, cronForInterval, enforceBudget, evaluateBudget,
  INTERVAL_HOURS, intervalMinutesFromCron, isResultsLimit, launchBlockReason, manualRunInput, maxMonthlyCostUsd, usdPerPostFrom, windowMinutesForInterval,
} from '../lib/apify-sync/control.ts'
import { limitsFromEnv } from '../lib/apify-sync/accounts.ts'
import { gapWarningMs } from '../lib/sync-gap.ts'

type Schedule = { id: string; isEnabled: boolean; cronExpression: string; actions: Array<Record<string, unknown>> }
const sched = (id: string, over: Partial<Schedule> = {}): Schedule => ({
  id, isEnabled: true, cronExpression: '7 * * * *', actions: [{ actorTaskId: 'task' }], ...over,
})

function fakeApify(o: { schedules?: Schedule[]; window?: string | null; used?: number; fail?: (m: string, p: string) => boolean } = {}) {
  const schedules = o.schedules ?? [sched('s1')]
  const input: Record<string, unknown> = { resultsLimit: 30, startUrls: ['g'], ...(o.window === null ? {} : { onlyPostsNewerThan: o.window ?? '70 minutes' }) }
  const writes: Array<{ path: string; body: unknown }> = []
  const methods = new Set<string>()
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const path = url.replace('https://api.apify.com/v2', '').split('?')[0]
    const method = init.method ?? 'GET'
    methods.add(method)
    assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer tok')
    assert.ok(!url.includes('tok'), 'el token nunca va en la URL')
    if (o.fail?.(method, path)) return new Response('{}', { status: 500 })
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    if (method === 'PUT') writes.push({ path, body })
    if (path === '/schedules') return Response.json({ data: { items: schedules.map((s) => ({ id: s.id })) } })
    if (path === '/users/me/limits')
      return Response.json({ data: { monthlyUsageCycle: { startAt: 'a', endAt: 'b' }, current: { monthlyUsageUsd: o.used ?? 0 } } })
    if (path === '/actor-tasks/task/input') return Response.json(Object.assign(input, body))
    const s = schedules.find((x) => path === `/schedules/${x.id}`)
    return s ? Response.json({ data: Object.assign(s, body) }) : new Response('{}', { status: 404 })
  }
  return { control: createApifyControl('tok', 'task', { fetchImpl }), schedules, input, writes, methods }
}

test('cron ↔ intervalo: ida y vuelta para todas las frecuencias; patrones raros → null', () => {
  for (const h of INTERVAL_HOURS) assert.equal(intervalMinutesFromCron(cronForInterval(h, 7)), h * 60)
  assert.equal(intervalMinutesFromCron('*/15 * * * *'), 15)
  for (const c of ['*/7 * * * *', '0 */5 * * *', '0 9 * * 1', '0 9,18 * * *', '', null]) assert.equal(intervalMinutesFromCron(c), null)
})

test('la ventana siempre supera el intervalo (sin huecos)', () => {
  for (const h of INTERVAL_HOURS) assert.ok(windowMinutesForInterval(h) > h * 60)
  assert.equal(windowMinutesForInterval(1), 70)
  assert.equal(windowMinutesForInterval(8), 540)
})

test('pausar y reactivar solo cambia isEnabled; es reversible e idempotente', async () => {
  const a = fakeApify()
  const before = structuredClone(a.schedules)
  assert.deepEqual((await a.control.setEnabled(false)).changed, ['s1'])
  assert.equal(a.schedules[0].isEnabled, false)
  assert.deepEqual((await a.control.setEnabled(false)).changed, [])
  await a.control.setEnabled(true)
  assert.deepEqual(a.schedules, before)
  assert.deepEqual(a.writes.map((w) => w.body), [{ isEnabled: false }, { isEnabled: true }])
  assert.deepEqual([...a.methods].sort(), ['GET', 'PUT'])
})

test('pausa TODOS los Schedules de la Task y no toca los ajenos', async () => {
  const a = fakeApify({ schedules: [sched('s1'), sched('otro', { actions: [{ actorTaskId: 'x' }] }), sched('s2')] })
  assert.deepEqual((await a.control.setEnabled(false)).changed, ['s1', 's2'])
  assert.equal(a.schedules[1].isEnabled, true)
  await assert.rejects(a.control.setEnabled(true), /2 Schedules/)
})

test('un Schedule compartido con otra Task no se modifica', async () => {
  const a = fakeApify({ schedules: [sched('s1', { actions: [{ actorTaskId: 'task' }, { actorTaskId: 'x' }] })] })
  await assert.rejects(a.control.setEnabled(false), /otras Tasks/)
  await assert.rejects(a.control.setInterval(8), /otras Tasks/)
  assert.equal(a.writes.length, 0)
})

test('si no se puede leer un Schedule, no se da la pausa por hecha', async () => {
  const a = fakeApify({ schedules: [sched('s1'), sched('s2')], fail: (m, p) => m === 'GET' && p === '/schedules/s2' })
  await assert.rejects(a.control.setEnabled(false), /HTTP 500/)
  assert.equal(a.writes.length, 0)
})

test('cada 1 h → 8 h: primero la ventana, luego el cron; conserva minuto, estado e input', async () => {
  const a = fakeApify({ schedules: [sched('s1', { isEnabled: false })] })
  const r = await a.control.setInterval(8)
  assert.deepEqual(a.writes, [
    { path: '/actor-tasks/task/input', body: { onlyPostsNewerThan: '540 minutes' } },
    { path: '/schedules/s1', body: { cronExpression: '7 */8 * * *' } },
  ])
  assert.deepEqual(r.previous, { cron: '7 * * * *', window: '70 minutes' })
  assert.equal(a.schedules[0].isEnabled, false)
  assert.equal(a.input.resultsLimit, 30)
})

test('cada 8 h → 1 h: primero el cron', async () => {
  const a = fakeApify({ schedules: [sched('s1', { cronExpression: '7 */8 * * *' })], window: '540 minutes' })
  await a.control.setInterval(1)
  assert.deepEqual(a.writes.map((w) => w.path), ['/schedules/s1', '/actor-tasks/task/input'])
})

test('si falla el segundo paso se informa y queda solape, no hueco', async () => {
  const a = fakeApify({ fail: (m, p) => m === 'PUT' && p.startsWith('/schedules/') })
  await assert.rejects(a.control.setInterval(8), /Cambio incompleto/)
  assert.equal(a.input.onlyPostsNewerThan, '540 minutes')
  assert.equal(a.schedules[0].cronExpression, '7 * * * *')
})

test('un Schedule con su propia ventana no se cambia a medias', async () => {
  const a = fakeApify({ schedules: [sched('s1', { actions: [{ actorTaskId: 'task', input: { onlyPostsNewerThan: '70 minutes' } }] })] })
  await assert.rejects(a.control.setInterval(8), /propia ventana/)
  assert.equal(a.writes.length, 0)
})

const usage = (usedUsd: number, limitUsd: number | null = null, cycleEnd: string | null = null) => ({ usedUsd, limitUsd, cycleStart: null, cycleEnd })

test('presupuesto: sin tope no bloquea; con tope y consumo desconocido sí', () => {
  const none = limitsFromEnv({})
  assert.equal(launchBlockReason(none, evaluateBudget(none, null)), null)
  const four = limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: '4' })
  assert.equal(evaluateBudget(four, usage(3.1)).status, 'ok')
  assert.equal(evaluateBudget(four, usage(3.2)).status, 'cerca')
  assert.equal(launchBlockReason(four, evaluateBudget(four, usage(3.99))), null)
  assert.match(launchBlockReason(four, evaluateBudget(four, usage(4))) ?? '', /tope mensual/)
  assert.match(launchBlockReason(four, evaluateBudget(four, null)) ?? '', /consumo/)
  const bad = limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: 'cuatro' })
  assert.match(launchBlockReason(bad, evaluateBudget(bad, usage(0))) ?? '', /número válido/)
  const off = limitsFromEnv({ APIFY_LAUNCHES_DISABLED: '1' })
  assert.match(launchBlockReason(off, evaluateBudget(off, null)) ?? '', /pausados/)
})

const VOLUME = { resultsLimit: 9, groups: 2 }

test('advertencia: compara el costo máximo con lo que queda (tope propio o límite de Apify)', () => {
  const four = limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: '4' })
  const run = (used: number, limit: number | null = 5) =>
    budgetWarning({ mode: 'run', volume: VOLUME, usdPerPost: 0.007, budget: evaluateBudget(four, usage(used, limit)) })
  assert.equal(run(3.8), null) // $0.126 cabe en $0.20
  assert.match(run(3.9) ?? '', /hasta \$0\.13 y solo te quedan \$0\.10/)
  // Sin tope propio manda el límite de Apify.
  const none = limitsFromEnv({})
  assert.match(budgetWarning({ mode: 'run', volume: VOLUME, usdPerPost: 0.007, budget: evaluateBudget(none, usage(4.95, 5)) }) ?? '', /\$0\.05/)
  assert.match(budgetWarning({ mode: 'run', volume: { resultsLimit: null, groups: 2 }, usdPerPost: 0.007, budget: evaluateBudget(four, usage(0)) }) ?? '', /No se puede estimar/)
  assert.equal(budgetWarning({ mode: 'run', volume: VOLUME, usdPerPost: 0.007, budget: evaluateBudget(none, null) }), null)
})

test('advertencia: las corridas programadas hasta la renovación', () => {
  const four = limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: '4' })
  const now = Date.parse('2026-12-28T00:00:00Z')
  const plan = (intervalMinutes: number) =>
    budgetWarning({ mode: 'schedule', volume: VOLUME, usdPerPost: 0.007, budget: evaluateBudget(four, usage(0, 5, '2027-01-27T00:00:00Z')), intervalMinutes, now })
  assert.equal(plan(1440), null) // 30 × $0.126 = $3.78
  assert.match(plan(720) ?? '', /60 corridas.*\$7\.56.*unas 31/)
})

test('REGRESIÓN: "Desde" respeta el máximo por grupo de la Task (antes pedía 100)', () => {
  assert.deepEqual(manualRunInput('2026-12-10', VOLUME), { onlyPostsNewerThan: '2026-12-10', resultsLimit: 9, viewOption: 'CHRONOLOGICAL' })
  assert.equal(manualRunInput('2026-12-10', null).resultsLimit, 9)
  assert.deepEqual(manualRunInput(undefined, VOLUME), {})
})

test('sin tope definido no se consulta a Apify', async () => {
  const state = await checkBudget(limitsFromEnv({}), { monthlyUsage: () => assert.fail('no debía consultarse') })
  assert.equal(state.status, 'sin_tope')
})

test('corte automático: apagado por defecto, pausa solo al llegar al tope', async () => {
  const run = async (env: Record<string, string>, used: number) => {
    const a = fakeApify({ used })
    return { alert: await enforceBudget(limitsFromEnv(env), a.control), enabled: a.schedules[0].isEnabled }
  }
  const on = { APIFY_MONTHLY_BUDGET_USD: '4', APIFY_BUDGET_AUTOPAUSE: '1' }
  assert.deepEqual(await run({ APIFY_MONTHLY_BUDGET_USD: '4' }, 9), { alert: null, enabled: true })
  assert.deepEqual(await run(on, 3.9), { alert: null, enabled: true })
  const cut = await run(on, 4.02)
  assert.equal(cut.enabled, false)
  assert.match(cut.alert ?? '', /Schedule pausado/)
})

test('corte automático: si Apify falla avisa y no lanza', async () => {
  const env = limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: '4', APIFY_BUDGET_AUTOPAUSE: '1' })
  assert.match((await enforceBudget(env, fakeApify({ fail: () => true }).control)) ?? '', /sin verificar/)
  const noPut = fakeApify({ used: 5, fail: (m) => m === 'PUT' })
  assert.match((await enforceBudget(env, noPut.control)) ?? '', /NO se pudo pausar/)
})

test('REGRESIÓN: cada 8 h el aviso de hueco no salta entre corridas', () => {
  const H = 3_600_000
  const runs = Array.from({ length: 6 }, (_, i) => ({ run_kind: 'scheduled', started_at: new Date(i * 8 * H).toISOString() }))
  assert.ok(gapWarningMs(runs) < 8 * H, 'sin el intervalo, el tope de 6 h daba falsa alarma')
  assert.ok(gapWarningMs(runs, 480) > 8 * H)
})

test('publicaciones por grupo: cambia solo resultsLimit y es reversible', async () => {
  const a = fakeApify()
  assert.deepEqual(await a.control.taskVolume(), { resultsLimit: 30, groups: 1 })
  assert.deepEqual(await a.control.setResultsLimit(9), { previous: 30, current: 9 })
  assert.deepEqual(a.writes, [{ path: '/actor-tasks/task/input', body: { resultsLimit: 9 } }])
  assert.equal(a.input.onlyPostsNewerThan, '70 minutes')
  await a.control.setResultsLimit(30)
  assert.equal(a.input.resultsLimit, 30)
})

test('publicaciones por grupo: no se cambia si el Schedule impone las suyas', async () => {
  const a = fakeApify({ schedules: [sched('s1', { actions: [{ actorTaskId: 'task', input: { resultsLimit: 30 } }] })] })
  await assert.rejects(a.control.setResultsLimit(9), /propio máximo/)
  assert.equal(a.writes.length, 0)
})

test('publicaciones por grupo: solo enteros de 1 a 100', () => {
  for (const v of [1, 9, 100]) assert.ok(isResultsLimit(v))
  for (const v of [0, -1, 101, 2.5, '9', null, undefined, NaN]) assert.ok(!isResultsLimit(v))
})

test('costo: datos reales de diciembre → $0.007 por publicación; 9 por grupo al día cabe en $4', () => {
  const extracted = [21, 32, 33, 34, 35, 41, 40, 33, 31, 34]
  const runs = extracted.map((n) => ({ posts_extracted: n, cost_usd: 0.2346 as number | null }))
  // Una corrida sin costo conocido no debe diluir el promedio.
  runs.push({ posts_extracted: 500, cost_usd: null })
  const perPost = usdPerPostFrom(runs)
  assert.equal(perPost.toFixed(4), '0.0070')
  assert.equal(maxMonthlyCostUsd({ resultsLimit: 9, groups: 2 }, 1440, perPost), 3.79)
  assert.equal(maxMonthlyCostUsd({ resultsLimit: null, groups: 2 }, 1440, perPost), null)
  assert.equal(usdPerPostFrom([]), 0.007)
})
