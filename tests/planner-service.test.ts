// El plan diario de punta a punta contra un Apify simulado: un plan por día, un
// lote a la vez, cada lote pagado una sola vez y nunca más de lo que hay.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reconcile } from '../lib/apify-sync/ledger.ts'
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
  const finish = (usd = 0.05) => w.finishRuns(TOKEN_O, usd)
  return { ...w, runs, finish }
}

test('fecha y hora locales, no las del servidor', () => {
  assert.deepEqual(localDate(Date.parse('2026-12-28T05:00:00Z'), 'America/Tijuana'), { date: '2026-12-27', hour: 21 })
  assert.deepEqual(localDate(Date.parse('2026-12-28T08:00:00Z'), 'America/Tijuana'), { date: '2026-12-28', hour: 0 })
})

test('día completo: un plan, un lote a la vez y se cierra; repetir el paso no gasta', async () => {
  const w = await ready()
  assert.equal((await w.step()).state, 'lanzado')
  assert.equal((await w.step()).state, 'esperando', 'con uno en curso no se lanza otro')
  assert.equal(w.runs.length, 1)
  w.finish()
  while ((await w.step()).state === 'lanzado') w.finish()
  assert.equal((await w.step()).state, 'terminado')
  const [plan] = w.plans
  assert.ok(plan.batches.length >= 2)
  assert.deepEqual([w.plans.length, plan.status, w.runs.length], [1, 'done', plan.batches.length])
  assert.equal(new Set(plan.batches.flatMap((b) => b.groups)).size, plan.batches.flatMap((b) => b.groups).length, 'cada grupo, una vez')
  assert.ok(plan.batches.reduce((n, b) => n + b.limit * b.groups.length, 0) <= plan.budget.posts)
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
        w.finish()
        await w.step().catch(() => null)
      }
      const [plan] = w.plans
      const paid = w.runs.flatMap((r) => r.input.startUrls.map((u: { url: string }) => u.url))
      assert.equal(new Set(paid).size, paid.length, `corte ${when} en ${cut}: grupo pagado dos veces`)
      assert.ok(paid.length >= 1, 'a lo más se pierde el lote dudoso')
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
  assert.match(w.plans[0].reason ?? '', /tope mensual|ya no alcanza/)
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

test('sin grupos activos no se gasta; al agregar uno, el plan sale el mismo día', async () => {
  const w = await ready()
  await w.service.setGroupStatus('g:rentas', 'paused')
  await w.service.setGroupStatus('g:1529634007310057', 'paused')
  assert.equal((await w.step()).state, 'sin_grupos')
  assert.deepEqual([w.plans.length, w.runs.length], [0, 0])
  await w.service.addGroup({ url: 'https://www.facebook.com/groups/nuevo' }, 'op')
  assert.equal((await w.step()).state, 'lanzado')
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
  while ((await w.step()).state === 'lanzado') w.finishRuns(TOKEN_B, 0.05)
  assert.deepEqual([w.runs.length, w.apify[TOKEN_B].runs.length], [1, w.plans[0].batches.length - 1])
  assert.equal(w.plans[0].status, 'done')
})

test('ciclo completo con el consumo de Apify atrasado un día: nunca se rebasa el tope y hay extracción hasta el final', async () => {
  const w = await ready()
  const end = w.clock.now + 30 * 24 * HOUR
  w.cycle.end = new Date(end).toISOString()
  let real = 0
  const perDay: number[] = []
  for (let d = 0; d < 30; d++) {
    const before = w.runs.length
    w.apify[TOKEN_O].used = real // lo de ayer ya se refleja; lo de hoy, no
    for (let h = 0; h < 12; h++) {
      const r = await w.step()
      if (r.state === 'lanzado') {
        // Cada corrida cuesta TODO lo autorizado.
        w.finishRuns(TOKEN_O, (run) => run.cap, false)
        real += w.runs[w.runs.length - 1].cap
      } else if (r.state !== 'esperando') break
      assert.ok(real <= 4, `día ${d}: ${real}`)
      w.clock.now += HOUR
    }
    perDay.push(w.runs.length - before)
    w.clock.now = Date.parse('2026-12-29T16:00:00Z') + d * 24 * HOUR
  }
  assert.ok(perDay.filter((n) => n > 0).length >= 28, perDay.join())
  assert.ok(real > 3.3, `aprovecha el crédito: ${real}`)
})

test('lo reservado por corridas sin conciliar se descuenta antes de planear', async () => {
  const w = await ready()
  await w.manual()
  await w.step()
  assert.equal(w.plans[0].budget.leftUsd.toFixed(2), (4 - (w.requests[0].max as number)).toFixed(2))
})

// ---------------------------------------------------------------- reservas

test('RESERVA: no se libera por terminar ni por esperar, solo cuando Apify ya refleja el cargo', async () => {
  const w = await ready()
  await w.manual()
  const account = { id: O, token: TOKEN_O }
  const audit = () => reconcile(w.ledger, account, 'taskO', { now: w.clock.now, fetchImpl: w.plannerDeps.fetchImpl })
  const reserved = () => w.launchRequests.committedUsd(O)
  const max = await reserved()
  assert.ok(max > 0)
  w.finishRuns(TOKEN_O, 0.1, false)
  assert.equal((await audit()).usedUsd, 0.1, 'lo ya cobrado cuenta aunque el consumo mensual diga 0')
  for (const hours of [1, 6, 48]) {
    w.clock.now += hours * HOUR
    await audit()
    assert.equal(await reserved(), max, `sigue reservado a las ${hours} h`)
  }
  w.apify[TOKEN_O].used = 0.1
  await audit()
  assert.equal(await reserved(), 0)
})

test('RESERVA: un consumo previo ajeno a las corridas no se confunde con su cargo', async () => {
  const w = await ready(0.3) // almacenamiento u otro uso
  await w.manual()
  const audit = () => reconcile(w.ledger, { id: O, token: TOKEN_O }, 'taskO', { now: w.clock.now, fetchImpl: w.plannerDeps.fetchImpl })
  w.finishRuns(TOKEN_O, 0.1, false)
  for (let i = 0; i < 3; i++, w.clock.now += HOUR) await audit()
  assert.ok((await w.launchRequests.committedUsd(O)) > 0, 'los $0.30 no son de esa corrida')
  w.apify[TOKEN_O].used = 0.4
  await audit()
  assert.equal(await w.launchRequests.committedUsd(O), 0)
})

test('RESERVA: que Apify borre corridas viejas de su lista no la libera', async () => {
  const w = await ready(2)
  const old = { id: 'vieja', status: 'SUCCEEDED', startedAt: '2026-12-28T01:00:00Z', finishedAt: '2026-12-28T01:01:00Z', usageTotalUsd: 2, meta: { origin: 'SCHEDULER' } }
  w.runs.push(old)
  await w.manual()
  const audit = () => reconcile(w.ledger, { id: O, token: TOKEN_O }, 'taskO', { now: w.clock.now, fetchImpl: w.plannerDeps.fetchImpl })
  w.finishRuns(TOKEN_O, 0.1, false)
  await audit()
  w.runs.shift() // Apify ya no la lista
  w.clock.now += HOUR
  await audit()
  assert.ok((await w.launchRequests.committedUsd(O)) > 0)
  w.apify[TOKEN_O].used = 2.1
  await audit()
  assert.equal(await w.launchRequests.committedUsd(O), 0)
})

test('RESERVA: un costo que aún cambia, o en cero, no concilia', async () => {
  const w = await ready()
  await w.manual()
  const audit = () => reconcile(w.ledger, { id: O, token: TOKEN_O }, 'taskO', { now: w.clock.now, fetchImpl: w.plannerDeps.fetchImpl })
  w.finishRuns(TOKEN_O, 0)
  await audit()
  w.clock.now += HOUR
  await audit()
  assert.ok((await w.launchRequests.committedUsd(O)) > 0, 'trajo algo y figura en cero')
  w.runs[0].usageTotalUsd = 0.05
  w.apify[TOKEN_O].used = 0.05
  await audit()
  assert.ok((await w.launchRequests.committedUsd(O)) > 0, 'acaba de cambiar')
  w.clock.now += 5 * 60_000
  await audit()
  assert.ok((await w.launchRequests.committedUsd(O)) > 0, 'dos lecturas muy juntas no bastan')
  w.clock.now += 10 * 60_000
  await audit()
  assert.equal(await w.launchRequests.committedUsd(O), 0)
})

test('RESERVA: lanzamiento sin respuesta: se enlaza si arrancó y se libera solo si consta que no', async () => {
  for (const started of [true, false]) {
    const w = await ready()
    let sent = false
    w.ctl.fault = (_u, m, p) => {
      if (p.endsWith('/runs') && m === 'POST') return (sent = true), started ? 'despues' : 'antes'
      return sent ? 'antes' : undefined
    }
    assert.equal((await w.manual()).unknown, 1)
    w.ctl.fault = undefined
    assert.equal(w.runs.length, started ? 1 : 0)
    const audit = () => reconcile(w.ledger, { id: O, token: TOKEN_O }, 'taskO', { now: w.clock.now, fetchImpl: w.plannerDeps.fetchImpl })
    await audit()
    assert.ok((await w.launchRequests.committedUsd(O)) > 0)
    w.clock.now += HOUR
    await audit()
    assert.deepEqual([w.requests[0].status, (await w.launchRequests.committedUsd(O)) > 0], started ? ['linked', true] : ['failed', false])
  }
})

test('RESERVA: si no se pueden leer las corridas, no se gasta', async () => {
  const w = await ready()
  w.ctl.fault = (_u, _m, p) => (p === '/actor-runs' ? 500 : undefined)
  assert.equal((await w.step()).state, 'sin_verificar')
  await assert.rejects(w.manual(), /No se pudo verificar/)
  assert.equal(w.runs.length, 0)
})

test('crédito gratuito: manda el incluido en el plan aunque el límite de la cuenta sea mayor', async () => {
  const w = await ready()
  await w.service.update(O, { budgetUsd: null, autoPause: false })
  Object.assign(w.apify[TOKEN_O], { limit: 100, credits: 5, used: 4.95 })
  await assert.rejects(w.manual(), /solo quedan \$0.05/)
  assert.equal(w.runs.length, 0)
})

test('con el saldo reservado espera a que se concilie y después continúa el mismo día', async () => {
  const w = await ready()
  await w.step()
  w.finishRuns(TOKEN_O, 0.05, false)
  w.plannerDeps.requests = { ...w.launchRequests, committedUsd: async (id) => ((await w.launchRequests.committedUsd(id)) > 0 ? 3.95 : 0) }
  assert.equal((await w.step()).state, 'esperando')
  assert.equal(w.plans[0].status, 'running')
  w.apify[TOKEN_O].used += 0.05
  w.clock.now += HOUR
  assert.equal((await w.step()).state, 'lanzado')
})

// ---------------------------------------------------------------- planificación viva

test('antes de cada lote valen los límites, el estado, la prioridad y los grupos de ese momento', async () => {
  const w = await ready()
  await w.step()
  const first = w.plans[0].batches[0].groups
  const other = ['g:rentas', 'g:1529634007310057'].find((k) => !first.includes(k)) as string
  await w.service.updateGroup(other, { limit: 4 })
  await w.service.addGroup({ url: 'https://www.facebook.com/groups/recien', limit: 3 }, 'op')
  w.finish()
  while ((await w.step()).state === 'lanzado') w.finish()
  const asked = new Map(w.plans[0].batches.flatMap((b) => b.groups.map((g) => [g, b.limit] as const)))
  assert.ok((asked.get(other) as number) <= 4, 'el máximo nuevo se respeta hoy mismo')
  assert.ok((asked.get('g:recien') as number) <= 3, 'el grupo nuevo entra hoy, con su máximo')
})

test('bajar el tope a mitad del día detiene lo que falta', async () => {
  const w = await ready()
  await w.step()
  w.finish(0.05)
  await w.service.update(O, { budgetUsd: 0.06 })
  const r = await w.step()
  assert.notEqual(r.state, 'lanzado')
  assert.equal(w.runs.length, 1)
})

test('la bitácora del plan conserva por qué se pidió cada grupo', async () => {
  const w = await ready()
  await w.step()
  const why = new Map(w.plans[0].decisions.map((d) => [d.group_key, `${d.posts} ${d.why}`]))
  const first = w.plans[0].batches[0].groups
  w.finish()
  assert.equal((await w.step()).state, 'lanzado')
  for (const k of first) assert.equal(w.plans[0].decisions.filter((d) => d.group_key === k).map((d) => `${d.posts} ${d.why}`)[0], why.get(k))
  assert.ok(w.plans[0].decisions.every((d) => d.why !== 'ya se pidió hoy'))
})
