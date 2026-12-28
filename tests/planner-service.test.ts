// El plan diario de punta a punta contra un Apify simulado: un plan por día, un
// lote a la vez, cada lote pagado una sola vez y nunca más de lo que hay.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { localDate } from '../lib/apify-sync/planner-service.ts'
import type { GroupPerformance } from '../lib/apify-sync/planner.ts'
import { O, setup, TOKEN_B, TOKEN_O } from './helpers/control-center.ts'

const HOUR = 3_600_000
const perf = (group_key: string, over: Partial<GroupPerformance> = {}): GroupPerformance => ({
  group_key, extracted: 100, unique_posts: 95, repeated: 5, duplicates: 0, cross_duplicates: 0, useful: 45, demands: 5, zones: 20,
  freshness_hours: 1, posts_per_day: 40, last_run_at: '2026-12-27T16:00:00Z', cost_usd: 0.7, ...over,
})

/** Cuenta con saldo y plan encendido, con dos grupos que caen en lotes distintos. */
async function ready(used = 0) {
  const w = setup()
  w.apify[TOKEN_O].used = used
  w.performance.push(perf('g:rentas'), perf('g:1529634007310057', { useful: 16, posts_per_day: 500 }))
  await w.service.activateAndResume(O)
  w.log.length = 0
  const runs = w.apify[TOKEN_O].runs
  /** Termina la corrida en curso, cobrando `usd`. */
  const finish = (usd = 0.05) => {
    w.requests.forEach((r) => (r.done = true))
    w.apify[TOKEN_O].used += usd
  }
  return { ...w, runs, finish }
}

test('fecha y hora locales, no las del servidor', () => {
  assert.deepEqual(localDate(Date.parse('2026-12-28T05:00:00Z'), 'America/Tijuana'), { date: '2026-12-27', hour: 21 })
  assert.deepEqual(localDate(Date.parse('2026-12-28T08:00:00Z'), 'America/Tijuana'), { date: '2026-12-28', hour: 0 })
})

test('día completo: un plan, un lote a la vez y se cierra; repetir el paso no gasta', async () => {
  const w = await ready()
  assert.equal((await w.step()).state, 'lanzado')
  const [plan] = w.plans
  assert.ok(plan.batches.length >= 2)
  assert.equal((await w.step()).state, 'esperando', 'con uno en curso no se lanza otro')
  assert.equal(w.runs.length, 1)
  for (let i = 1; i < plan.batches.length; i++) {
    w.finish()
    assert.equal((await w.step()).state, 'lanzado')
  }
  w.finish()
  assert.equal((await w.step()).state, 'terminado')
  assert.equal((await w.step()).state, 'terminado')
  assert.deepEqual([w.plans.length, w.plans[0].status, w.runs.length], [1, 'done', plan.batches.length])
  // Cada corrida lleva exactamente los grupos, el máximo y la ventana del plan, y un tope de costo.
  w.runs.forEach((r, i) => {
    assert.deepEqual([r.input.resultsLimit, r.input.onlyPostsNewerThan, r.input.startUrls.length, r.input.viewOption], [plan.batches[i].limit, plan.batches[i].window, plan.batches[i].groups.length, 'CHRONOLOGICAL'])
    assert.ok(r.cap > 0)
  })
  assert.ok(w.requests.every((r) => r.kind === 'scheduled' && r.accountId === O))
})

test('apagado o antes de la hora no se consulta ni se gasta nada', async () => {
  const w = await ready()
  w.clock.now = Date.parse('2026-12-28T14:59:00Z') // 6:59 en Tijuana
  assert.equal((await w.step()).state, 'temprano')
  await w.service.pauseActive()
  w.clock.now += HOUR
  assert.equal((await w.step()).state, 'apagado')
  assert.deepEqual([w.plans.length, w.runs.length], [0, 0])
})

test('llamadas simultáneas (reloj y webhooks a la vez): una sola corrida', async () => {
  const w = await ready()
  await Promise.allSettled(Array.from({ length: 6 }, () => w.step()))
  assert.deepEqual([w.plans.length, w.runs.length], [1, 1])
  w.finish()
  await Promise.allSettled(Array.from({ length: 6 }, () => w.step()))
  assert.equal(w.runs.length, 2)
})

test('el proceso muere en CADA llamada a Apify, antes o después: ningún lote se paga dos veces y el día se completa', async () => {
  for (const when of ['antes', 'despues'] as const) {
    for (let cut = 1; cut <= 14; cut++) {
      const w = await ready()
      let n = 0
      let dead = false
      w.ctl.fault = () => (dead ? 'antes' : ++n === cut ? ((dead = true), when) : undefined)
      await w.step().catch(() => null)
      w.ctl.fault = undefined
      // El reloj sigue llamando cada hora; las corridas terminan entre llamadas.
      for (let h = 0; h < 14; h++) {
        w.clock.now += HOUR
        w.requests.filter((r) => r.status === 'linked').forEach((r) => (r.done = true))
        await w.step().catch(() => null)
      }
      const [plan] = w.plans
      const paid = w.runs.map((r) => JSON.stringify(r.input))
      assert.equal(new Set(paid).size, paid.length, `corte ${when} en ${cut}: lote repetido`)
      assert.ok(paid.length <= plan.batches.length && paid.length >= plan.batches.length - 1, 'a lo más se pierde el lote dudoso')
      assert.equal(plan.status, 'done', `corte ${when} en ${cut}`)
    }
  }
})

test('consumo sin verificar: no se gasta ni se guarda plan; se reintenta la hora siguiente', async () => {
  const w = await ready()
  w.ctl.fault = (_u, _m, p) => (p === '/users/me/limits' ? 'antes' : undefined)
  assert.equal((await w.step()).state, 'sin_verificar')
  assert.deepEqual([w.plans.length, w.runs.length], [0, 0])
  w.ctl.fault = undefined
  assert.equal((await w.step()).state, 'lanzado')
})

test('sin saldo se detiene; al renovarse el ciclo el mismo día, retoma solo', async () => {
  const w = await ready()
  w.apify[TOKEN_O].used = 4
  assert.deepEqual([(await w.step()).state, w.plans.length], ['detenido', 0])
  w.apify[TOKEN_O].used = 3.95 // no alcanza para una muestra diaria
  assert.deepEqual([(await w.step()).state, w.plans.length, w.runs.length], ['detenido', 0, 0])
  w.apify[TOKEN_O].used = 0
  assert.equal((await w.step()).state, 'lanzado')
})

test('si el saldo se agota a medio plan, el resto no se lanza y queda el motivo', async () => {
  const w = await ready()
  await w.step()
  w.finish(3.99)
  const r = await w.step()
  assert.deepEqual([r.state, w.plans[0].status, w.runs.length], ['detenido', 'stopped', 1])
  assert.match(w.plans[0].reason ?? '', /solo quedan/)
})

test('un horario encendido a mano en Apify se apaga antes de gastar; si no se puede, no se lanza', async () => {
  const w = await ready()
  w.apify[TOKEN_O].schedules[0].isEnabled = true
  w.ctl.fault = (_u, m, p) => (m === 'PUT' && p.startsWith('/schedules') ? 500 : undefined)
  await assert.rejects(w.step())
  assert.equal(w.runs.length, 0)
  w.ctl.fault = undefined
  assert.equal((await w.step()).state, 'lanzado')
  assert.deepEqual(w.enabled(TOKEN_O), [false])
})

test('un grupo pausado o eliminado después de planear ya no se paga', async () => {
  const w = await ready()
  await w.step()
  const [first] = w.plans[0].batches
  const other = ['g:rentas', 'g:1529634007310057'].find((k) => !first.groups.includes(k)) as string
  await w.service.setGroupStatus(other, 'paused')
  w.finish()
  assert.equal((await w.step()).state, 'terminado')
  assert.equal(w.runs.length, 1)
})

test('sin grupos activos queda anotado, sin gastar', async () => {
  const w = await ready()
  await w.service.setGroupStatus('g:rentas', 'paused')
  await w.service.setGroupStatus('g:1529634007310057', 'paused')
  assert.equal((await w.step()).state, 'sin_grupos')
  assert.deepEqual([w.plans[0].status, w.runs.length], ['skipped', 0])
})

test('si se pierde el aviso de un lote, el siguiente espera 90 minutos y continúa', async () => {
  const w = await ready()
  await w.step()
  w.clock.now += HOUR
  assert.equal((await w.step()).state, 'esperando')
  w.clock.now += HOUR
  assert.equal((await w.step()).state, 'lanzado')
  assert.equal(w.runs.length, 2)
})

test('cambio manual de cuenta a medio día: el plan sigue con la activa y no repite lotes', async () => {
  const w = await ready()
  const { id } = await w.connect()
  await w.step()
  w.finish()
  await w.service.activateAndResume(id)
  while ((await w.step()).state === 'lanzado') w.requests.forEach((r) => (r.done = true))
  assert.deepEqual([w.runs.length, w.apify[TOKEN_B].runs.length], [1, w.plans[0].batches.length - 1])
  assert.equal(w.plans[0].status, 'done')
})

test('ciclo completo: cada corrida cuesta su máximo y aun así nunca se rebasa el tope, y alcanza hasta el final', async () => {
  const w = await ready()
  const end = w.clock.now + 30 * 24 * HOUR
  // El ciclo simulado de Apify termina siempre 5 días después de "ahora": aquí se fija a 30 días.
  const limits = w.plannerDeps.fetchImpl
  w.plannerDeps.fetchImpl = async (url, init) => {
    const res = await (limits as typeof fetch)(url, init)
    if (!url.endsWith('/users/me/limits')) return res
    const body = await res.json()
    body.data.monthlyUsageCycle.endAt = new Date(end).toISOString()
    return Response.json(body)
  }
  const perDay: number[] = []
  for (let d = 0; d < 30; d++) {
    const before = w.runs.length
    for (let h = 0; h < 12; h++) {
      const r = await w.step()
      if (r.state !== 'lanzado') break
      const { input } = w.runs[w.runs.length - 1]
      w.finish(input.startUrls.length * input.resultsLimit * 0.007 + 0.001)
      assert.ok(w.apify[TOKEN_O].used <= 4, `día ${d}: ${w.apify[TOKEN_O].used}`)
    }
    perDay.push(w.runs.length - before)
    w.clock.now += 24 * HOUR
  }
  assert.ok(perDay.every((n) => n > 0), 'hay extracción todos los días')
  assert.ok(w.apify[TOKEN_O].used > 3.4, `aprovecha el crédito: ${w.apify[TOKEN_O].used}`)
})

test('lo autorizado a corridas en curso se descuenta antes de planear', async () => {
  const w = await ready()
  await w.manual() // autoriza hasta $0.17 y sigue en curso
  await w.step()
  assert.equal(w.plans[0].budget.leftUsd.toFixed(2), (4 - (w.requests[0].max as number)).toFixed(2))
})
