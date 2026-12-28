// Centro de control: cuentas de Apify, grupos, aprovisionamiento, transiciones y
// lanzamientos, contra un Apify simulado con sus reglas y con fallos inyectados.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toControlError } from '../lib/apify-sync/account-service.ts'
import { AccountStoreError, limitsFromEnv, loadAccount, type AccountStore } from '../lib/apify-sync/accounts.ts'
import { desiredState, inputErrors, parseGroupUrl, pickSchemaFields, projectVolume, runInputs, type Project } from '../lib/apify-sync/project.ts'
import { ENV, G1, G2, O, SCHEMA, setup, TOKEN_B, TOKEN_C, TOKEN_O } from './helpers/control-center.ts'

const GO = { confirm: true }
const G3 = 'https://www.facebook.com/groups/nuevo.grupo'

// ---------------------------------------------------------------- configuración

test('la configuración central nace de la Task verificada, sin campos ajenos y con respaldo', async () => {
  const w = setup()
  const p = await w.service.project()
  assert.deepEqual(p.config.input, { resultsLimit: 9, onlyPostsNewerThan: '1500 minutes', viewOption: 'CHRONOLOGICAL' })
  assert.deepEqual([p.config.actor_id, p.config.cron, p.config.timezone, p.config.default_budget_usd], ['actor1', '0 0 * * *', 'America/Tijuana', 4])
  assert.deepEqual(p.groups.map((g) => [g.group_key, g.url]), [['g:rentas', G1], ['g:1529634007310057', G2]])
  assert.ok(!JSON.stringify([w.db.project, w.db.initial]).includes('no-debe-copiarse'))
  assert.deepEqual(w.log, [], 'inicializar solo lee')
  await Promise.all([w.service.project(), w.service.project()])
  assert.equal(w.db.project?.config.version, 1)
})

test('una Task sin máximo por grupo nunca inicializa sin límite', async () => {
  const w = setup()
  delete w.apify[TOKEN_O].tasks[0].input.resultsLimit
  assert.equal((await w.service.project()).config.input.resultsLimit, 9)
})

test('esquema oficial: tipos, rangos, opciones, formato y campos desconocidos', () => {
  const ok = { startUrls: [{ url: G1 }], resultsLimit: 9, viewOption: 'CHRONOLOGICAL', onlyPostsNewerThan: '1500 minutes' }
  assert.deepEqual(inputErrors(SCHEMA, ok), [])
  assert.deepEqual(inputErrors(SCHEMA, { ...ok, onlyPostsNewerThan: '2026-12-01' }), [])
  for (const [bad, why] of [
    [{ ...ok, startUrls: undefined }, /falta startUrls|debe ser array/], [{ ...ok, resultsLimit: 0 }, /fuera de rango/], [{ ...ok, resultsLimit: 1.5 }, /integer/],
    [{ ...ok, viewOption: 'X' }, /opción/], [{ ...ok, onlyPostsNewerThan: 'ayer' }, /formato/], [{ ...ok, cookies: 'x' }, /cookies no existe/],
  ] as const) assert.match(inputErrors(SCHEMA, bad).join(), why)
  assert.deepEqual(pickSchemaFields(SCHEMA, { ...ok, cookies: 'x', viewOption: null }), { startUrls: ok.startUrls, resultsLimit: 9, onlyPostsNewerThan: '1500 minutes' })
})

test('enlaces de grupo: una sola forma por grupo; se rechaza lo que no es un grupo', () => {
  for (const u of [G1, 'facebook.com/groups/rentas', 'https://m.facebook.com/groups/Rentas/?ref=share&mibextid=x', 'https://www.facebook.com/groups/rentas/permalink/123/', ' http://web.facebook.com/groups/rentas#x '])
    assert.equal(parseGroupUrl(u)?.key, 'g:rentas', u)
  for (const u of ['', 'hola', 'https://evil.com/groups/rentas', 'https://facebook.com.evil.com/groups/x', 'https://www.facebook.com/share/g/abc/', 'https://www.facebook.com/groups/', 'https://www.facebook.com/groups/feed/', 'javascript:alert(1)', 5])
    assert.equal(parseGroupUrl(u), null, String(u))
})

// ---------------------------------------------------------------- cuenta vacía

test('cuenta vacía: solo con el token queda completa, verificada y EN PAUSA', async () => {
  const w = setup()
  const r = await w.connect()
  const b = w.apify[TOKEN_B]
  assert.deepEqual([r.problems, r.label, r.created], [[], 'nombre-userB', ['Task', 'webhook', 'horario en pausa']])
  const [task] = b.tasks
  assert.equal(task.actId, 'actor1')
  assert.deepEqual(task.input, { startUrls: [{ url: G2 }, { url: G1 }], resultsLimit: 9, onlyPostsNewerThan: '1500 minutes', viewOption: 'CHRONOLOGICAL' })
  assert.deepEqual(task.options, { build: 'latest', memoryMbytes: 4096, maxTotalChargeUsd: 0.17 })
  assert.deepEqual([b.webhooks[0].condition.actorTaskId, b.webhooks[0].requestUrl, b.webhooks[0].eventTypes.length], [task.id, `https://renta/api/webhooks/apify?account=${r.id}`, 4])
  assert.deepEqual([b.schedules[0].cronExpression, b.schedules[0].timezone, b.schedules[0].isEnabled], ['0 0 * * *', 'America/Tijuana', false])
  assert.deepEqual([w.get(r.id).monthly_budget_usd, w.get(r.id).auto_pause, w.get(r.id).setup_status, w.get(r.id).is_active], [4, true, 'ready', false])
  assert.equal(JSON.parse(b.webhooks[0].headersTemplate)['x-apify-secret'], w.vault.get(r.id)?.webhookSecret)
  assert.deepEqual(w.db.steps, ['configuración', 'Task', 'webhook', 'horario', 'verificación'])
  assert.deepEqual([b.runs.length, w.log.some((l) => l.startsWith('userO'))], [0, false], 'ni corridas ni cambios en la cuenta anterior')
})

test('cuenta vacía: no depende de ninguna otra cuenta', async () => {
  const w = setup()
  await w.service.project()
  delete w.apify[TOKEN_O]
  const r = await w.connect()
  assert.deepEqual([r.problems, w.apify[TOKEN_B].tasks[0].input.startUrls.length], [[], 2])
})

test('secretos: el de la cuenta anterior no llega a la nueva y el token no aparece en nada', async () => {
  const w = setup()
  await w.connect()
  const all = JSON.stringify([w.apify[TOKEN_B], w.rows, w.db, await w.service.list(), await w.service.listGroups()])
  assert.ok(!all.includes('secO') && !all.includes('tok_'))
  assert.ok(!JSON.stringify([w.rows, w.db, await w.service.list()]).includes('secreto-nuevo'))
})

test('alta: exige autorización y un token válido; no registra la original como nueva', async () => {
  const w = setup()
  await assert.rejects(w.connect(TOKEN_B, { authorized: false }), /autorizó/)
  await assert.rejects(w.connect('tok_inexistente_00000000000'), /rechazó el token/)
  await assert.rejects(w.connect('corto'), /formato/)
  await assert.rejects(w.connect(TOKEN_B, { budgetUsd: 0 }), /tope/)
  await assert.rejects(w.connect(TOKEN_O), /ya está registrada como "Cuenta principal"/)
  assert.equal(w.rows.length, 1)
})

test('presupuesto de una cuenta nueva: el del proyecto, sin pasar del máximo de su plan', async () => {
  const w = setup()
  w.apify[TOKEN_B].limit = 2
  assert.equal(w.get((await w.connect()).id).monthly_budget_usd, 2)
  assert.equal(w.get((await w.connect(TOKEN_C, { budgetUsd: 1.5 })).id).monthly_budget_usd, 1.5)
})

test('Actor: sin acceso o con permisos completos no se crea nada', async () => {
  for (const [change, why] of [
    [(w: ReturnType<typeof setup>) => (w.ctl.fault = (u, _m, p) => (u === 'userB' && p === '/acts/actor1' ? 404 : undefined)), /no está disponible/],
    [(w: ReturnType<typeof setup>) => (w.actor.actorPermissionLevel = 'FULL_PERMISSIONS'), /permisos limitados/],
    [(w: ReturnType<typeof setup>) => (w.ctl.fault = (u, _m, p) => (u === 'userB' && p.endsWith('/validate-input') ? 400 : undefined)), /Apify rechazó la configuración/],
  ] as const) {
    const w = setup()
    await w.service.project()
    change(w)
    const r = await w.connect()
    assert.match(r.problems[0], why)
    assert.deepEqual([w.apify[TOKEN_B].tasks.length, w.get(r.id).setup_status], [0, 'failed'])
    await assert.rejects(w.service.activateAndResume(r.id, GO), why)
    assert.deepEqual([w.get(O).is_active, w.enabled(TOKEN_O)], [true, [true]])
  }
})

// ---------------------------------------------------------------- interrupciones

test('se corta en CADA llamada, antes o después de ejecutarse: al retomar no duplica nada', async () => {
  // Recorre todas las escrituras de la preparación y las lecturas intermedias.
  for (const when of ['antes', 'despues'] as const) {
    for (let cut = 1; cut <= 24; cut++) {
      const w = setup()
      await w.service.project()
      let n = 0
      let dead = false
      // Desde la llamada `cut` todo falla, como si la función hubiera muerto.
      w.ctl.fault = (u, _m, p) => {
        if (u !== 'userB' || p.startsWith('/users/me')) return undefined
        if (dead) return 'antes'
        if (++n === cut) return (dead = true), when
        return undefined
      }
      await w.connect().catch(() => null)
      w.ctl.fault = undefined
      const r = await w.connect()
      const b = w.apify[TOKEN_B]
      assert.deepEqual([r.problems, b.tasks.length, b.webhooks.length, b.schedules.length, b.schedules[0].isEnabled], [[], 1, 1, 1, false], `corte ${when} en la llamada ${cut}`)
      assert.deepEqual([w.rows.length, w.get(r.id).setup_status], [2, 'ready'])
    }
  }
})

test('un corte pasajero se absorbe solo, sin repetir creaciones', async () => {
  const w = setup()
  await w.service.project()
  const failed = new Set<string>()
  w.ctl.fault = (_u, m, p) => {
    const k = `${m} ${p}`
    if (failed.has(k)) return undefined
    failed.add(k)
    return m === 'POST' ? 'despues' : 503
  }
  assert.deepEqual((await w.connect()).problems, [])
  const b = w.apify[TOKEN_B]
  assert.deepEqual([b.tasks.length, b.webhooks.length, b.schedules.length], [1, 1, 1])
})

test('mantenimiento: retoma lo interrumpido, sin encender ni cambiar de cuenta, y se detiene tras 5 fallos', async () => {
  const w = setup()
  await w.service.project()
  w.ctl.fault = (u, m, p) => (u === 'userB' && m === 'POST' && p === '/webhooks' ? 500 : undefined)
  const { id, problems } = await w.connect()
  assert.match(problems[0], /HTTP 500/)
  for (let i = 0; i < 8; i++) await w.service.maintain()
  assert.equal(w.get(id).setup_attempts, 5)
  // Un proceso muerto a la mitad se ve como 'running': también se retoma.
  w.ctl.fault = undefined
  Object.assign(w.get(id), { setup_status: 'running', setup_attempts: 1 })
  await w.service.maintain()
  assert.deepEqual([w.get(id).setup_status, w.enabled(TOKEN_B), w.get(O).is_active], ['ready', [false], true])
})

test('diagnóstico y reparación: detecta y repone Task, webhook, grupos y horario', async () => {
  const w = setup()
  const { id } = await w.connect()
  const b = w.apify[TOKEN_B]
  const cases: Array<[() => void, RegExp]> = [
    [() => (b.webhooks.length = 0), /webhook/],
    [() => (b.webhooks[0].isEnabled = false), /desactivado/],
    [() => (b.tasks[0].input.startUrls = []), /no coinciden/],
    [() => (b.tasks[0].input.resultsLimit = 500), /no coinciden/],
    [() => (b.tasks[0].options.maxTotalChargeUsd = 99), /no coinciden/],
    [() => (b.schedules[0].cronExpression = '*/5 * * * *'), /horario/],
    [() => ((b.tasks.length = 0), (b.webhooks.length = 0), (b.schedules[0].actions = [])), /ya no existe/],
  ]
  for (const [breakIt, why] of cases) {
    breakIt()
    assert.match((await w.service.check(id)).problems.join(' '), why)
    const r = await w.service.prepare(id)
    if (/desactivado/.test(String(why))) {
      assert.match(r.problems[0], /Actívalo/) // Apify no permite reactivarlo por API.
      b.webhooks[0].isEnabled = true
      await w.service.prepare(id)
    } else assert.deepEqual(r.problems, [], String(why))
  }
  assert.deepEqual([b.tasks.length, b.webhooks.length, b.schedules.length, b.schedules[0].isEnabled], [1, 1, 1, false])
})

// ---------------------------------------------------------------- transiciones

test('activar: pausa y confirma la anterior antes de encender la nueva', async () => {
  const w = setup()
  const { id } = await w.connect()
  w.log.length = 0
  const r = await w.service.activateAndResume(id, GO)
  assert.equal(r.ok, true)
  assert.deepEqual(w.log.filter((l) => l.includes('enabled')).map((l) => l.replace(/-\d+ /, ' ')), ['userO PUT /schedules/schO enabled=false', 'userB PUT /schedules/schedules-userB enabled=true'])
  assert.deepEqual([w.rows.filter((x) => x.is_active).map((x) => x.id), w.enabled(TOKEN_O), w.enabled(TOKEN_B)], [[id], [false], [true]])
  // Repetir no cambia nada, y se puede volver.
  w.log.length = 0
  await w.service.activateAndResume(id, GO)
  assert.deepEqual(w.log, [])
  w.apify[TOKEN_O].used = 0
  await w.service.activateAndResume(O, GO)
  assert.deepEqual([w.get(O).is_active, w.enabled(TOKEN_O), w.enabled(TOKEN_B)], [true, [true], [false]])
})

test('estado de la anterior desconocido (token vencido, caída o pausa no confirmada): no se cambia', async () => {
  const breakers: Array<(w: ReturnType<typeof setup>) => void> = [
    (w) => delete w.apify[TOKEN_O],
    (w) => (w.ctl.fault = (u, _m, p) => (u === 'userO' && p.startsWith('/schedules') ? 'antes' : undefined)),
    (w) => (w.ctl.fault = (u, m) => (u === 'userO' && m === 'PUT' ? 500 : undefined)),
    // Apify responde 200 pero el Schedule sigue encendido.
    (w) => Object.defineProperty(w.apify[TOKEN_O].schedules[0], 'isEnabled', { get: () => true, set: () => undefined, enumerable: true }),
  ]
  for (const breakIt of breakers) {
    const w = setup()
    const { id } = await w.connect()
    breakIt(w)
    await assert.rejects(w.service.activateAndResume(id, GO), /No se cambió de cuenta/)
    assert.deepEqual([w.get(O).is_active, w.enabled(TOKEN_B)], [true, [false]])
  }
})

test('si falla el encendido, ninguna cuenta queda gastando y se puede reintentar', async () => {
  const w = setup()
  const { id } = await w.connect()
  w.ctl.fault = (u, m, p) => (u === 'userB' && m === 'PUT' && p.startsWith('/schedules') ? 500 : undefined)
  const r = await w.service.activateAndResume(id, GO)
  assert.deepEqual([r.ok, w.get(id).is_active, w.enabled(TOKEN_O), w.enabled(TOKEN_B)], [false, true, [false], [false]])
  w.ctl.fault = undefined
  assert.equal((await w.service.activateAndResume(id, GO)).ok, true)
})

test('eliminar: nunca la original ni la activa; pausa su horario antes', async () => {
  const w = setup()
  const { id } = await w.connect()
  await assert.rejects(w.service.remove(O), /original/)
  await w.service.activate(id)
  await assert.rejects(w.service.remove(id), /Activa otra/)
  await w.service.activate(O)
  w.apify[TOKEN_B].schedules[0].isEnabled = true
  await w.service.remove(id)
  assert.deepEqual([w.enabled(TOKEN_B), w.vault.has(id)], [[false], false])
})

test('editar: límites propios, y el token solo si es de la misma cuenta', async () => {
  const w = setup()
  await w.service.update(O, { budgetUsd: null, autoPause: false })
  assert.deepEqual([w.get(O).limits_managed, w.get(O).monthly_budget_usd, w.get(O).auto_pause], [true, null, false])
  await assert.rejects(w.service.update(O, { token: TOKEN_B }), /otra cuenta de Apify/)
  w.apify.tok_original_rotado_00000 = w.apify[TOKEN_O]
  await w.service.update(O, { token: 'tok_original_rotado_00000' })
  const a = await loadAccount(w.store, 'original', ENV)
  assert.deepEqual([a?.token, a?.taskId, a?.webhookSecret, a?.ready], ['tok_original_rotado_00000', 'taskO', 'secO', true])
})

// ---------------------------------------------------------------- concurrencia

test('concurrencia: dos altas del mismo token dejan una cuenta y un juego de recursos', async () => {
  const w = setup()
  const rs = await Promise.all([w.connect(), w.connect(), w.connect()])
  const b = w.apify[TOKEN_B]
  assert.deepEqual([new Set(rs.map((r) => r.id)).size, w.rows.length, b.tasks.length, b.webhooks.length, b.schedules.length], [1, 2, 1, 1, 1])
})

test('concurrencia: activaciones cruzadas terminan con una sola cuenta activa y una sola extrayendo', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 0
  const [b, c] = [await w.connect(TOKEN_B), await w.connect(TOKEN_C)]
  const all = [b.id, c.id, O, c.id, b.id, O]
  await Promise.allSettled(all.map((id) => w.service.activateAndResume(id, GO)))
  const on = [TOKEN_O, TOKEN_B, TOKEN_C].filter((t) => w.enabled(t)[0])
  assert.deepEqual([w.rows.filter((r) => r.is_active).length, on.length], [1, 1])
  const active = w.rows.find((r) => r.is_active)?.id
  assert.equal(on[0], { [O]: TOKEN_O, [b.id]: TOKEN_B, [c.id]: TOKEN_C }[active as string], 'extrae la activa')
})

test('concurrencia: con otra operación en curso, todo lo que cambia o gasta espera y luego se niega', async () => {
  const w = setup()
  const { id } = await w.connect()
  w.holdLock(60_000)
  const busy = /otra operación de Apify en curso/
  await Promise.all(
    [w.service.activateAndResume(id, GO), w.service.addGroup({ url: G3 }, 'op'), w.service.setInterval(12, true, 'op'), w.service.pauseActive(), w.service.remove(id), w.manual(), w.recover(O)].map((p) => assert.rejects(p, busy)),
  )
  // Si quien lo tenía murió, el bloqueo caduca y se puede seguir.
  w.holdLock(-1)
  assert.equal((await w.service.activateAndResume(id, GO)).ok, true)
})

test('un proceso que perdió el bloqueo no puede cambiar de cuenta', async () => {
  const w = setup()
  const { id } = await w.connect()
  // Justo antes de escribir el cambio, el bloqueo pasa a otro.
  w.ctl.fault = (u, m, p) => (u === 'userO' && m === 'PUT' && p.startsWith('/schedules') ? (w.holdLock(60_000), undefined) : undefined)
  await assert.rejects(w.service.activateAndResume(id, GO).catch((e) => Promise.reject(toControlError(e))), /Otra operación cambió/)
  assert.deepEqual([w.get(O).is_active, w.enabled(TOKEN_O), w.enabled(TOKEN_B)], [true, [false], [false]])
})

// ---------------------------------------------------------------- grupos

test('grupos: agregar, pausar, reactivar, editar y eliminar se llevan solos a Apify', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 0
  await w.service.maintain()
  const urls = () => w.apify[TOKEN_O].tasks[0].input.startUrls.map((u: { url: string }) => u.url)
  assert.deepEqual(urls(), [G2, G1])
  assert.equal((await w.service.addGroup({ url: `${G3}/?ref=share`, confirm: true }, 'op')).ok, true)
  assert.deepEqual(urls(), [G2, G3, G1])
  await assert.rejects(w.service.addGroup({ url: 'https://m.facebook.com/groups/Nuevo.Grupo' }, 'op'), /ya está en la lista/)
  await assert.rejects(w.service.addGroup({ url: 'https://www.facebook.com/share/g/abc' }, 'op'), /enlace completo/)
  await w.service.setGroupStatus('g:rentas', 'paused', true)
  assert.deepEqual(urls(), [G2, G3])
  await assert.rejects(w.service.addGroup({ url: G1 }, 'op'), /en pausa. Reactívalo/)
  await w.service.updateGroup('g:nuevo.grupo', { name: 'Mi grupo' })
  await w.service.removeGroup('g:nuevo.grupo')
  assert.deepEqual(urls(), [G2])
  await w.service.setGroupStatus('g:rentas', 'active', true)
  assert.deepEqual(urls(), [G2, G1])
  assert.deepEqual(w.enabled(TOKEN_O), [true], 'sincronizar no enciende ni pausa')
  assert.equal(w.get(O).synced_version, w.db.project?.config.version)
  await assert.rejects(w.service.updateGroup('g:otro', {}), /ya no existe/)
})

test('grupos: con todos en pausa se detiene la extracción y no se puede gastar', async () => {
  const w = setup()
  await w.service.maintain()
  await w.service.setGroupStatus('g:rentas', 'paused', true)
  const r = await w.service.setGroupStatus('g:1529634007310057', 'paused', true)
  assert.match(r.message, /No quedan grupos activos/)
  assert.deepEqual(w.enabled(TOKEN_O), [false])
  await assert.rejects(w.manual(), /No hay grupos/)
  await assert.rejects(w.service.activateAndResume(O, GO), /No hay grupos/)
  assert.match((await w.connect()).problems[0], /No hay grupos/)
})

test('grupos: si Apify no responde, el cambio queda guardado y el mantenimiento lo lleva después', async () => {
  const w = setup()
  await w.service.maintain()
  w.ctl.fault = (_u, m, p) => (m === 'PUT' && p.endsWith('/input') ? 'antes' : undefined)
  const r = await w.service.addGroup({ url: G3, confirm: true }, 'op')
  assert.deepEqual([r.ok, w.db.project?.groups.length, w.apify[TOKEN_O].tasks[0].input.startUrls.length], [false, 3, 2])
  assert.equal((await w.service.list())[0].needsAttention, true)
  w.ctl.fault = undefined
  await w.service.maintain()
  assert.equal(w.apify[TOKEN_O].tasks[0].input.startUrls.length, 3)
  assert.equal((await w.service.list())[0].needsAttention, false)
})

test('una cuenta nueva o rezagada recibe los grupos vigentes al activarse', async () => {
  const w = setup()
  const { id } = await w.connect()
  await w.service.addGroup({ url: G3, confirm: true }, 'op')
  await w.service.setGroupStatus('g:rentas', 'paused', true)
  assert.equal(w.apify[TOKEN_B].tasks[0].input.startUrls.length, 2, 'la inactiva no se toca hasta usarla')
  await w.service.activateAndResume(id, GO)
  assert.deepEqual(w.apify[TOKEN_B].tasks[0].input.startUrls, [{ url: G2 }, { url: G3 }])
  await w.connect(TOKEN_C)
  assert.deepEqual(w.apify[TOKEN_C].tasks[0].input.startUrls, [{ url: G2 }, { url: G3 }])
})

test('máximo propio por grupo: otra corrida del mismo horario; hasta dos máximos distintos', async () => {
  const w = setup()
  await w.service.maintain()
  assert.equal((await w.service.updateGroup('g:rentas', { limit: 20, confirm: true })).ok, true)
  const [s] = w.apify[TOKEN_O].schedules
  assert.deepEqual(s.actions.map((a: { input: { resultsLimit: number; startUrls: unknown[] } }) => [a.input.resultsLimit, a.input.startUrls]), [[9, [{ url: G2 }]], [20, [{ url: G1 }]]])
  assert.deepEqual((await w.service.check(O)).problems, [])
  const p = await w.service.project()
  assert.deepEqual(projectVolume(p), { groups: 2, runs: 2, maxPosts: 29 })
  await assert.rejects(w.service.addGroup({ url: G3, limit: 30, confirm: true }, 'op'), /hasta 2 máximos/)
  // De vuelta al general: una sola corrida, sin input propio.
  await w.service.updateGroup('g:rentas', { limit: null })
  assert.deepEqual(s.actions.map((a: { input?: unknown }) => a.input), [undefined])
})

test('frecuencia: horario y ventana cambian juntos y en el orden que evita huecos', async () => {
  const w = setup()
  await w.service.maintain()
  const writes = async (hours: number) => {
    w.log.length = 0
    await w.service.setInterval(hours, true, 'op')
    return w.log.map((l) => (l.includes('/input') ? 'ventana' : l.includes('/schedules') ? 'horario' : 'otro'))
  }
  assert.deepEqual(await writes(6), ['horario', 'ventana'], 'al reducir, primero el horario')
  assert.deepEqual([w.apify[TOKEN_O].schedules[0].cronExpression, w.apify[TOKEN_O].tasks[0].input.onlyPostsNewerThan], ['0 */6 * * *', '420 minutes'])
  assert.deepEqual(await writes(12), ['ventana', 'horario'], 'al ampliar, primero la ventana')
  await assert.rejects(w.service.setInterval(5, true, 'op'), /no válida/)
  await assert.rejects(w.service.setDefaultLimit(500, true, 'op'), /no válida/)
})

// ---------------------------------------------------------------- presupuesto

test('presupuesto: lo que sube el costo avisa antes de guardar; lo que lo baja, no', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 0
  await w.service.maintain()
  const v = w.db.project?.config.version
  const warned = (e: { code?: string; message: string }) => e.code === 'budget_warning' && /tu tope es \$4.00/.test(e.message)
  await assert.rejects(w.service.addGroup({ url: G3 }, 'op'), warned)
  await assert.rejects(w.service.setInterval(1, false, 'op'), warned)
  await assert.rejects(w.service.setDefaultLimit(50, false, 'op'), warned)
  assert.equal(w.db.project?.config.version, v, 'no guardó nada')
  assert.equal((await w.service.setDefaultLimit(3, false, 'op')).ok, true)
  assert.equal((await w.service.addGroup({ url: G3 }, 'op')).ok, true, 'ahora cabe')
})

test('presupuesto: con el tope alcanzado, o sin confirmar la advertencia, no se activa nada', async () => {
  const w = setup()
  const { id } = await w.connect()
  const untouched = () => assert.deepEqual([w.get(O).is_active, w.enabled(TOKEN_O), w.enabled(TOKEN_B)], [true, [true], [false]])
  w.apify[TOKEN_B].used = 4
  await assert.rejects(w.service.activateAndResume(id, GO), /tope mensual/)
  untouched()
  // No cabe ni una corrida: ni confirmando.
  w.apify[TOKEN_B].used = 3.95
  await assert.rejects(w.service.activateAndResume(id, GO), (e: { code?: string }) => e.code === 'launch_blocked')
  untouched()
  // Cabe la siguiente, pero no las del resto del ciclo: se puede confirmar.
  w.apify[TOKEN_B].used = 3.5
  await assert.rejects(w.service.activateAndResume(id, { confirm: false }), (e: { code?: string }) => e.code === 'budget_warning')
  untouched()
  w.ctl.fault = (u, _m, p) => (u === 'userB' && p === '/users/me/limits' ? 'antes' : undefined)
  await assert.rejects(w.service.activateAndResume(id, GO), /No se activó|No se pudo verificar/)
  untouched()
})

test('extracción manual: grupos vigentes, tope de costo en Apify y solicitud ligada a la cuenta', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 0
  const r = await w.manual({ from: '2026-12-20' })
  const [run] = w.apify[TOKEN_O].runs
  assert.deepEqual([r, run.cap, run.input.onlyPostsNewerThan, run.input.resultsLimit, run.input.startUrls.length], [{ started: 1, unknown: 0, maxPosts: 18 }, 0.17, '2026-12-20', 9, 2])
  assert.deepEqual(w.requests.map((q) => [q.accountId, q.status, q.runId]), [[O, 'linked', run.id]])
  await assert.rejects(w.manual(), /Ya hay una extracción manual/)
  assert.equal(w.apify[TOKEN_O].runs.length, 1)
})

test('extracción manual: doble clic simultáneo paga una sola corrida', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 0
  await Promise.allSettled([w.manual(), w.manual(), w.manual()])
  assert.equal(w.apify[TOKEN_O].runs.length, 1)
})

test('extracción manual: si Apify no contesta nunca se repite el pago', async () => {
  // Arrancó, pero se cortó la respuesta: se encuentra entre las recientes.
  const a = setup()
  a.apify[TOKEN_O].used = 0
  a.ctl.fault = (_u, m, p) => (m === 'POST' && p.endsWith('/runs') ? 'despues' : undefined)
  assert.deepEqual(await a.manual(), { started: 1, unknown: 0, maxPosts: 18 })
  assert.equal(a.apify[TOKEN_O].runs.length, 1)
  // No se sabe: queda registrada para que el webhook la vincule y bloquea otra.
  const b = setup()
  b.apify[TOKEN_O].used = 0
  b.ctl.fault = (_u, m, p) => (m === 'POST' && p.endsWith('/runs') ? 'antes' : undefined)
  assert.deepEqual(await b.manual(), { started: 0, unknown: 1, maxPosts: 18 })
  assert.equal(b.requests[0].status, 'launching')
  await assert.rejects(b.manual(), /en curso/)
  // Rechazo claro (4xx): se marca fallida y se puede reintentar.
  const c = setup()
  c.apify[TOKEN_O].used = 0
  c.ctl.fault = (_u, m, p) => (m === 'POST' && p.endsWith('/runs') ? 402 : undefined)
  await assert.rejects(c.manual(), /HTTP 402/)
  assert.equal(c.requests[0].status, 'failed')
})

test('extracción manual: bloqueada con tope alcanzado, consumo desconocido o sin webhook', async () => {
  const w = setup()
  await assert.rejects(w.manual(), /tope mensual/)
  w.apify[TOKEN_O].used = 3.95
  await assert.rejects(w.manual(), /hasta \$0.13 y solo quedan \$0.05/)
  w.ctl.fault = (_u, _m, p) => (p === '/users/me/limits' ? 'antes' : undefined)
  await assert.rejects(w.manual(), /No se pudo verificar el consumo/)
  w.ctl.fault = undefined
  w.apify[TOKEN_O].used = 0
  w.apify[TOKEN_O].webhooks.length = 0
  await assert.rejects(w.manual(), /No se lanzó la extracción.*webhook/)
  assert.deepEqual([w.apify[TOKEN_O].runs.length, w.requests.length], [0, 0])
})

test('recuperación: solo la cuenta activa, solo si cabe entera, con tope y sin repetir', async () => {
  const w = setup()
  const { id } = await w.connect()
  w.apify[TOKEN_O].used = 3.7
  await assert.rejects(w.recover(O, 60), /[Pp]uede costar hasta \$0.42/)
  w.apify[TOKEN_O].used = 0
  assert.deepEqual(await w.recover(O, 60), { id: w.apify[TOKEN_O].runs[0].id })
  assert.equal(w.apify[TOKEN_O].runs[0].cap, 0.54)
  await assert.rejects(w.recover(id), /ya no es la activa/)
  w.ctl.fault = (_u, m, p) => (m === 'POST' && p.endsWith('/runs') ? 'antes' : undefined)
  assert.deepEqual(await w.recover(O, 60), { unknown: true }, 'no se atribuye una corrida anterior')
})

// ---------------------------------------------------------------- lectura y compatibilidad

test('listar: saldo y consumo; con Apify caído, el último dato marcado como antiguo', async () => {
  const w = setup()
  await w.connect()
  const [o, b] = await w.service.list()
  assert.deepEqual([o.usage?.usedUsd, o.usage?.remainingUsd, o.credentials], [5, 0, 'vercel'])
  assert.match(o.blocked ?? '', /tope mensual/)
  assert.deepEqual([b.usage?.remainingUsd, b.budgetUsd, b.blocked], [4, 4, null])
  delete w.apify[TOKEN_B]
  const [, old] = await w.service.list()
  assert.deepEqual([old.usage?.stale, old.connection.ok], [true, false])
  assert.match(old.connection.detail ?? '', /rechazó el token/)
})

test('grupos: costo mensual por grupo', async () => {
  const w = setup()
  const l = await w.service.listGroups()
  assert.deepEqual([l.defaultLimit, l.intervalMinutes, l.groups.map((g) => g.monthlyUsd)], [9, 1440, [1.89, 1.89]])
})

test('sin las migraciones se opera con Vercel; con otro error no se adivina la cuenta', async () => {
  const failing = (code: string) => ({ list: async () => { throw new AccountStoreError('x', { code, message: 'm' }) } }) as unknown as AccountStore
  for (const code of ['42P01', '42703', 'PGRST205']) {
    const a = await loadAccount(failing(code), 'active', ENV)
    assert.deepEqual([a?.id, a?.token, a?.limits.budgetUsd], [null, ENV.APIFY_TOKEN, 4])
    await assert.rejects(loadAccount(failing(code), { id: 'x' }, ENV))
  }
  await assert.rejects(loadAccount(failing('57014'), 'active', ENV))
  assert.match(toControlError(new AccountStoreError('x', { code: 'PGRST205' })).message, /migración/)
  assert.ok(!toControlError(new Error('tok_secreto')).message.includes('tok_'))
})

test('una cuenta sin credenciales nunca usa las de Vercel', async () => {
  const w = setup()
  const { id } = await w.connect()
  w.vault.delete(id)
  const a = await loadAccount(w.store, { id }, ENV)
  assert.deepEqual([a?.token, a?.webhookSecret, a?.ready], ['', '', false])
})

test('límites de Vercel: valores inválidos se detectan', () => {
  assert.deepEqual(limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: ' 4 ' }), { budgetUsd: 4, invalid: false, autoPause: false, launchesDisabled: false })
  assert.equal(limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: '-1' }).invalid, true)
})

test('plan: mismos grupos en otro orden no cambian nada; sin grupos activos no hay plan', () => {
  const g = (key: string, status: 'active' | 'paused' = 'active') => ({ group_key: key, url: `https://www.facebook.com/groups/${key.slice(2)}`, name: null, status, results_limit: null })
  const config = { actor_id: 'a', input: { resultsLimit: 9, onlyPostsNewerThan: '1500 minutes' }, task_options: {}, cron: '0 0 * * *', timezone: 'UTC', default_budget_usd: 4, version: 1 }
  const a: Project = { config, groups: [g('g:b'), g('g:a')] }
  assert.deepEqual(desiredState(a), desiredState({ config, groups: [g('g:a'), g('g:b')] }))
  assert.equal(desiredState({ config, groups: [g('g:a', 'paused')] }), null)
  assert.equal(runInputs(a).length, 1)
})

// ---------------------------------------------------------------- presupuesto estricto

test('presupuesto estricto: manda el menor entre tu tope y el límite de Apify; sin verificar, no se gasta', async () => {
  const w = setup()
  await w.service.update(O, { budgetUsd: null, autoPause: false })
  w.apify[TOKEN_O].used = 4.95 // sin tope propio, el límite de Apify es $5
  await assert.rejects(w.manual(), /solo quedan \$0.05/)
  w.apify[TOKEN_O].used = 5
  await assert.rejects(w.manual(), /límite de Apify de \$5/)
  w.apify[TOKEN_O].used = 0
  w.ctl.fault = (_u, _m, p) => (p === '/users/me/limits' ? 'antes' : undefined)
  await assert.rejects(w.manual(), /No se pudo verificar/)
  assert.equal(w.apify[TOKEN_O].runs.length, 0)
})

test('presupuesto estricto: lo comprometido en corridas en curso cuenta como gastado', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 3.7
  await w.manual() // autoriza $0.17
  assert.equal(w.requests[0].max, 0.17)
  w.requests[0].kind = 'recovery' // sigue en curso, pero no es manual
  w.apify[TOKEN_O].used = 3.75
  await assert.rejects(w.manual(), /descontando \$0.17 de corridas en curso/)
  w.requests[0].done = true
  await w.manual()
  assert.equal(w.apify[TOKEN_O].runs.length, 2)
})

test('presupuesto estricto: el tope autorizado a Apify nunca pasa de lo que queda', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 3.87 // caben $0.126, pero no el margen ($0.17)
  await w.manual()
  assert.equal(w.apify[TOKEN_O].runs[0].cap, 0.13)
})

test('recuperación: si el hueco se cerró mientras se esperaba el bloqueo, no se paga', async () => {
  const w = setup()
  await w.connect()
  w.apify[TOKEN_O].used = 0
  w.ctl.gapOpen = false
  await assert.rejects(w.recover(O), /ya no necesita/)
  w.ctl.gapOpen = true
  await w.manual()
  await assert.rejects(w.recover(O), /en curso que puede cubrirlo/)
  assert.equal(w.apify[TOKEN_O].runs.length, 1)
})

test('en pausa, el aviso de una corrida vieja no lanza una recuperación', async () => {
  const w = setup()
  w.apify[TOKEN_O].used = 0
  await w.service.pauseActive()
  await assert.rejects(w.recover(O), /en pausa/)
  assert.equal(w.apify[TOKEN_O].runs.length, 0)
})

// ---------------------------------------------------------------- respaldo y verificación

test('respaldo: guarda todo sin secretos y la restauración devuelve Apify a su estado original, en pausa', async () => {
  const w = setup()
  const before = structuredClone({ t: w.apify[TOKEN_O].tasks[0], s: w.apify[TOKEN_O].schedules[0] })
  w.apify[TOKEN_O].webhooks[0].headersTemplate = '{"x-apify-secret":"secO"}'
  await w.service.maintain()
  await w.service.updateGroup('g:rentas', { limit: 20, confirm: true })
  await w.service.setInterval(12, true, 'op')
  const saved = JSON.stringify(w.db.initial)
  assert.ok(saved.includes('"omitted_input_fields":["cookies"]') && saved.includes('"had_headers":true'))
  assert.ok(!saved.includes('secO') && !saved.includes('no-debe-copiarse'))
  await w.service.restoreBackup()
  const { tasks: [t], schedules: [s] } = w.apify[TOKEN_O]
  assert.deepEqual(t.input, before.t.input)
  assert.deepEqual(t.options, { ...before.t.options, maxTotalChargeUsd: null })
  assert.deepEqual([s.cronExpression, s.timezone, s.actions, s.isEnabled], [before.s.cronExpression, before.s.timezone, before.s.actions, false])
  // El mantenimiento no la vuelve a pisar; activar sí retoma el control.
  await w.service.maintain()
  assert.equal(s.cronExpression, '0 0 * * *')
  assert.equal((await w.service.list())[0].needsAttention, false)
  w.apify[TOKEN_O].used = 0
  await w.service.activateAndResume(O, GO)
  assert.equal(s.cronExpression, '0 */12 * * *')
})

test('verificación en seco: revisa todo sin escribir en Apify ni en la base', async () => {
  const w = setup()
  w.apify[TOKEN_O].schedules[0].isEnabled = false
  const rows = structuredClone(w.rows)
  const lines = await w.service.verify()
  const of = (l: string) => lines.find((x) => x.label.startsWith(l))
  assert.match(of('Configuración')?.detail ?? '', /2 grupos, máximo 9, ventana 1500 minutes, horario 0 0/)
  assert.deepEqual([of('Actor')?.ok, of('Extracción')?.detail, of('Task')?.ok], [true, 'en pausa', false], 'aún difieren los enlaces y el tope')
  assert.deepEqual([w.log, w.db.project, w.rows], [[], null, rows])
  await w.service.maintain()
  assert.ok((await w.service.verify()).every((l) => l.ok))
})
