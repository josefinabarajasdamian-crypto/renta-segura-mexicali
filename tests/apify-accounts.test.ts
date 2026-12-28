// Cuentas de Apify administradas desde el panel, contra un Apify simulado con
// varias cuentas y un almacén en memoria.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AccountStoreError, limitsFromEnv, loadAccount, type AccountRow, type AccountStore } from '../lib/apify-sync/accounts.ts'
import { createAccountService, toControlError } from '../lib/apify-sync/account-service.ts'

const ENV = { APIFY_TOKEN: 'tok_original_000000000000', APIFY_TASK_ID: 'taskO', APIFY_WEBHOOK_SECRET: 'secO', APIFY_MONTHLY_BUDGET_USD: '4', APIFY_BUDGET_AUTOPAUSE: '1' }
const TOKEN_B = 'tok_negocio_0000000000000'
const O = 'id-original'
const ACTORS = ['actor1']

interface World {
  user: string
  used: number
  tasks: Array<{ id: string; name: string; actId: string; input: Record<string, unknown> }>
  webhooks: Array<Record<string, any>>
  schedules: Array<Record<string, any>>
}

function setup(o: { fail?: (user: string, method: string, path: string) => number | undefined } = {}) {
  const input = { startUrls: ['g1', 'g2'], resultsLimit: 9, onlyPostsNewerThan: '1500 minutes' }
  const apify: Record<string, World> = {
    [ENV.APIFY_TOKEN]: {
      user: 'userO', used: 5,
      tasks: [{ id: 'taskO', name: 'original', actId: 'actor1', input }],
      webhooks: [{ id: 'whO', requestUrl: 'https://renta/api/webhooks/apify', condition: { actorTaskId: 'taskO' } }],
      schedules: [{ id: 'schO', isEnabled: true, cronExpression: '0 0 * * *', timezone: 'America/Tijuana', actions: [{ actorTaskId: 'taskO' }] }],
    },
    [TOKEN_B]: { user: 'userB', used: 0, tasks: [], webhooks: [], schedules: [] },
  }
  const log: string[] = []
  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const token = String((init.headers as Record<string, string>).Authorization).replace('Bearer ', '')
    assert.ok(!url.includes('tok_'), 'el token nunca va en la URL')
    const path = url.replace('https://api.apify.com/v2', '').split('?')[0]
    const method = init.method ?? 'GET'
    const w = apify[token]
    if (!w) return new Response('{}', { status: 401 })
    const status = o.fail?.(w.user, method, path)
    if (status) return new Response('{}', { status })
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    if (method !== 'GET') log.push(`${w.user} ${method} ${path}${body?.isEnabled === undefined ? '' : ` enabled=${body.isEnabled}`}`)
    const data = (d: unknown) => Response.json({ data: d })
    if (path.startsWith('/acts/')) return ACTORS.includes(path.slice(6)) ? data({ id: path.slice(6), isPublic: true }) : new Response('{}', { status: 404 })
    if (path === '/users/me') return data({ id: w.user, username: w.user })
    if (path === '/users/me/limits')
      return data({ monthlyUsageCycle: { startAt: '2026-12-28T00:00:00Z', endAt: '2027-01-27T00:00:00Z' }, limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: w.used } })
    for (const [name, list] of [['actor-tasks', w.tasks], ['webhooks', w.webhooks], ['schedules', w.schedules]] as const) {
      const items = list as Array<Record<string, any>>
      if (path === `/${name}` && method === 'GET') return data({ items })
      if (path === `/${name}` && method === 'POST') {
        // Reglas documentadas de Apify: campos obligatorios, Actor accesible y nombre único.
        const bad = (status: number, type: string) => Response.json({ error: { type, message: 'texto de Apify' } }, { status })
        const action = body.actions?.[0]
        if (name === 'actor-tasks' && !ACTORS.includes(body.actId)) return bad(404, 'record-not-found')
        if (name === 'webhooks' && !(body.eventTypes?.length && body.requestUrl && w.tasks.some((t) => t.id === body.condition?.actorTaskId))) return bad(400, 'invalid-input')
        if (name === 'schedules' && !(body.name && body.cronExpression && action?.type === 'RUN_ACTOR_TASK' && w.tasks.some((t) => t.id === action.actorTaskId))) return bad(400, 'invalid-input')
        if (body.name && items.some((x) => x.name === body.name)) return bad(409, 'actor-name-not-unique')
        const item = { id: `${name}-${w.user}`, ...body }
        items.push(item)
        return data(item)
      }
      const item = items.find((x) => path === `/${name}/${x.id}` || path === `/${name}/${x.id}/input`)
      if (item && path.endsWith('/input')) return Response.json(Object.assign(item.input, body))
      if (item) return data(Object.assign(item, body))
    }
    return new Response('{}', { status: 404 })
  }

  const blank = {
    token_secret_id: null, task_id: null, apify_user_id: null, apify_username: null, authorization_confirmed_at: null, authorization_confirmed_by: null,
    authorization_ref: null, limits_managed: false, monthly_budget_usd: null, auto_pause: false, last_checked_at: null, last_check_ok: null,
    last_check_detail: null, usage_usd: null, usage_limit_usd: null, cycle_start: null, cycle_end: null,
  }
  const rows: AccountRow[] = [{ ...blank, id: O, label: 'Cuenta principal', is_original: true, is_active: true }]
  const vault = new Map<string, { token: string; webhookSecret: string }>()
  const get = (id: string) => rows.find((r) => r.id === id) as AccountRow
  const store: AccountStore = {
    list: async () => rows.map((r) => ({ ...r })),
    secrets: async (id) => vault.get(id) ?? null,
    create: async (a) => {
      const id = `id-${a.userId}`
      rows.push({ ...blank, id, label: a.label, is_original: false, is_active: false, token_secret_id: 's', task_id: a.taskId, apify_user_id: a.userId, apify_username: a.username, limits_managed: true, monthly_budget_usd: a.budgetUsd, auto_pause: a.autoPause, authorization_confirmed_at: 'hoy', authorization_confirmed_by: a.authorizedBy, authorization_ref: a.authorizationRef })
      vault.set(id, { token: a.token, webhookSecret: a.webhookSecret })
      return id
    },
    setToken: async (id, v) => {
      vault.set(id, { token: v.token, webhookSecret: v.webhookSecret ?? vault.get(id)?.webhookSecret ?? '' })
      Object.assign(get(id), { token_secret_id: 's', apify_user_id: v.userId, ...(v.taskId ? { task_id: v.taskId } : {}) })
    },
    update: async (id, patch) => void Object.assign(get(id), patch),
    activate: async (id) => rows.forEach((r) => (r.is_active = r.id === id)),
    remove: async (id) => void (rows.splice(rows.indexOf(get(id)), 1), vault.delete(id)),
    history: async () => [],
  }
  const service = createAccountService({ store, env: ENV, baseUrl: 'https://renta/', newSecret: () => 'secreto-nuevo', fetchImpl })
  const create = (over: Record<string, unknown> = {}) =>
    service.create({ label: 'Negocio', token: TOKEN_B, budgetUsd: 4, autoPause: true, authorized: true, ...over }, 'op@x.com')
  return { service, store, rows, vault, apify, log, create, get }
}

test('registrar: prepara Task, webhook y Schedule EN PAUSA, sin tocar la cuenta original', async () => {
  const w = setup()
  const { id, problems } = await w.create()
  assert.deepEqual(problems, [])
  const b = w.apify[TOKEN_B]
  assert.equal(b.tasks[0].actId, 'actor1')
  assert.equal(b.tasks[0].input.resultsLimit, 9)
  assert.equal(b.webhooks[0].requestUrl, `https://renta/api/webhooks/apify?account=${id}`)
  assert.deepEqual(JSON.parse(b.webhooks[0].headersTemplate), { 'x-apify-secret': 'secreto-nuevo' })
  assert.deepEqual([b.schedules[0].isEnabled, b.schedules[0].actions[0].type, b.schedules[0].timezone], [false, 'RUN_ACTOR_TASK', 'America/Tijuana'])
  assert.ok(w.log.every((l) => l.startsWith('userB')), 'solo escribe en la cuenta nueva')
  assert.equal(w.get(id).is_active, false)
  // Repetir la preparación no duplica nada.
  await w.service.prepare(id)
  assert.deepEqual([b.tasks.length, b.webhooks.length, b.schedules.length], [1, 1, 1])
})

test('registrar: exige autorización, token válido y que no esté repetida', async () => {
  const w = setup()
  await assert.rejects(w.create({ authorized: false }), /autorizó/)
  await assert.rejects(w.create({ token: 'tok_inexistente_00000000000' }), /rechazó el token/)
  await assert.rejects(w.create({ token: 'corto' }), /formato/)
  await assert.rejects(w.create({ budgetUsd: 0 }), /tope/)
  // La original, aunque todavía no se haya identificado.
  await assert.rejects(w.create({ token: ENV.APIFY_TOKEN }), /ya está registrada como "Cuenta principal"/)
  assert.equal(w.rows.length, 1)
  await w.create()
  await assert.rejects(w.create({ label: 'Otra' }), /ya está registrada como "Negocio"/)
})

test('registrar: si la preparación falla, la cuenta queda guardada y se puede reintentar', async () => {
  let broken = true
  const w = setup({ fail: (u, m, p) => (broken && u === 'userB' && m === 'POST' && p === '/webhooks' ? 500 : undefined) })
  const { id, problems } = await w.create()
  assert.match(problems[0], /HTTP 500/)
  assert.equal(w.get(id).last_check_ok, false)
  await assert.rejects(w.service.activate(id), /No se cambió de cuenta/)
  broken = false
  assert.equal((await w.service.prepare(id)).ok, true)
})

test('activar: primero pausa la anterior, no enciende la nueva y se puede volver', async () => {
  const w = setup()
  const { id } = await w.create()
  w.log.length = 0
  const r = await w.service.activate(id)
  assert.match(r.message, /en pausa/)
  assert.deepEqual(w.log, ['userO PUT /schedules/schO enabled=false'])
  assert.equal(w.get(id).is_active, true)
  assert.equal(w.apify[TOKEN_B].schedules[0].isEnabled, false)
  await w.service.activate(O)
  assert.deepEqual(w.rows.filter((x) => x.is_active).map((x) => x.id), [O])
})

test('activar: si no se puede pausar la anterior, no cambia nada', async () => {
  const w = setup({ fail: (u, m) => (u === 'userO' && m === 'PUT' ? 500 : undefined) })
  const { id } = await w.create()
  await assert.rejects(w.service.activate(id), /no se pudo pausar "Cuenta principal"/)
  assert.equal(w.get(O).is_active, true)
})

test('activar: con el token anterior vencido cambia, pero avisa', async () => {
  const w = setup()
  const { id } = await w.create()
  delete w.apify[ENV.APIFY_TOKEN]
  assert.match((await w.service.activate(id)).message, /token ya no sirve/)
  assert.equal(w.get(id).is_active, true)
})

test('editar: límites propios, y el token solo si es de la misma cuenta', async () => {
  const w = setup()
  await w.service.update(O, { budgetUsd: null, autoPause: false })
  assert.deepEqual([w.get(O).limits_managed, w.get(O).monthly_budget_usd, w.get(O).auto_pause], [true, null, false])
  await assert.rejects(w.service.update(O, { token: TOKEN_B }), /otra cuenta de Apify/)
  // La original pasa sus credenciales de Vercel al panel sin perder la Task ni el webhook.
  w.apify.tok_original_rotado_00000 = w.apify[ENV.APIFY_TOKEN]
  await w.service.update(O, { token: 'tok_original_rotado_00000' })
  const a = await loadAccount(w.store, 'original', ENV)
  assert.deepEqual([a?.token, a?.taskId, a?.webhookSecret, a?.ready], ['tok_original_rotado_00000', 'taskO', 'secO', true])
})

test('eliminar: nunca la original ni la activa; pausa su Schedule antes', async () => {
  const w = setup()
  const { id } = await w.create()
  await assert.rejects(w.service.remove(O), /original/)
  await w.service.activate(id)
  await assert.rejects(w.service.remove(id), /Activa otra/)
  await w.service.activate(O)
  w.apify[TOKEN_B].schedules[0].isEnabled = true
  await w.service.remove(id)
  assert.equal(w.apify[TOKEN_B].schedules[0].isEnabled, false)
  assert.equal(w.vault.has(id), false)
})

test('listar: saldo, consumo y renovación; jamás credenciales', async () => {
  const w = setup()
  await w.create()
  const list = await w.service.list()
  assert.ok(!/tok_|sec[O-]|secreto/.test(JSON.stringify(list)), 'sin credenciales')
  const [o, b] = list
  assert.deepEqual([o.usage?.usedUsd, o.usage?.remainingUsd, o.usage?.cycleEnd, o.credentials], [5, 0, '2027-01-27T00:00:00Z', 'vercel'])
  assert.match(o.blocked ?? '', /tope mensual/)
  assert.deepEqual([b.usage?.usedUsd, b.usage?.remainingUsd, b.budgetUsd, b.blocked], [0, 4, 4, null])
  // Sin respuesta de Apify se muestra el último consumo, marcado como antiguo.
  delete w.apify[TOKEN_B]
  const [, old] = await w.service.list()
  assert.deepEqual([old.usage?.stale, old.connection.ok], [true, false])
  assert.match(old.connection.detail ?? '', /rechazó el token/)
})

test('sin la migración se opera con Vercel; con otro error no se adivina la cuenta', async () => {
  const failing = (code: string) => ({ list: async () => { throw new AccountStoreError('x', { code, message: 'm' }) } }) as unknown as AccountStore
  for (const code of ['42P01', 'PGRST205']) {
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
  const { id } = await w.create()
  w.vault.delete(id)
  const a = await loadAccount(w.store, { id }, ENV)
  assert.deepEqual([a?.token, a?.webhookSecret, a?.ready], ['', '', false])
})

test('límites de Vercel: valores inválidos se detectan', () => {
  assert.deepEqual(limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: ' 4 ' }), { budgetUsd: 4, invalid: false, autoPause: false, launchesDisabled: false })
  assert.equal(limitsFromEnv({ APIFY_MONTHLY_BUDGET_USD: '-1' }).invalid, true)
})

test('comprobar la original: acepta el webhook ligado al Actor y distingue lo que falla', async () => {
  const w = setup()
  const hook = w.apify[ENV.APIFY_TOKEN].webhooks[0]
  const check = async (patch: Record<string, unknown>) => {
    Object.assign(hook, { isEnabled: true }, patch)
    return (await w.service.check(O)).problems
  }
  assert.deepEqual(await check({ condition: { actorTaskId: 'taskO' } }), [])
  assert.deepEqual(await check({ condition: { actorId: 'actor1', actorTaskId: null } }), [])
  assert.match((await check({ condition: { actorId: 'otro' } }))[0], /otra Task u otro Actor/)
  assert.match((await check({ condition: { actorId: 'actor1', actorTaskId: 'otra' } }))[0], /otra Task u otro Actor/)
  assert.match((await check({ condition: { actorId: 'actor1' }, isEnabled: false }))[0], /desactivado/)
  const [missing] = await check({ requestUrl: 'https://otro.sitio/hook' })
  assert.match(missing, /No se encontró/)
  assert.ok(!missing.includes('Preparar'), 'la original no tiene ese botón')
  assert.deepEqual(w.log, [], 'comprobar nunca escribe en Apify')
})

const GO = { usdPerPost: 0.007, confirm: false }

test('alta mínima: nombre, token y autorización bastan; presupuesto predeterminado con corte', async () => {
  const w = setup()
  const minimal = { label: 'Negocio', token: TOKEN_B, authorized: true }
  const { id } = await w.service.create(minimal, 'op@x.com')
  assert.deepEqual([w.get(id).monthly_budget_usd, w.get(id).auto_pause, w.get(id).usage_usd], [4, true, 0])
  assert.equal(w.apify[TOKEN_B].tasks[0].input.resultsLimit, 9)

  // Hereda el tope de la cuenta activa, sin pasar del máximo del plan ($5).
  const other = setup()
  await other.service.update(O, { budgetUsd: 3 })
  assert.equal(other.get((await other.service.create(minimal, 'op@x.com')).id).monthly_budget_usd, 3)
  const high = setup()
  await high.service.update(O, { budgetUsd: 50 })
  assert.equal(high.get((await high.service.create(minimal, 'op@x.com')).id).monthly_budget_usd, 5)
})

test('activar y continuar: pausa la anterior, cambia y enciende la nueva, en ese orden', async () => {
  const w = setup()
  const { id } = await w.create()
  w.log.length = 0
  const r = await w.service.activateAndResume(id, { ...GO, confirm: true })
  assert.equal(r.ok, true)
  assert.deepEqual(w.log, ['userO PUT /schedules/schO enabled=false', 'userB PUT /schedules/schedules-userB enabled=true'])
  assert.deepEqual(w.rows.filter((x) => x.is_active).map((x) => x.id), [id])
  // Repetir no cambia nada; y con la activa en pausa, la reactiva.
  w.log.length = 0
  await w.service.activateAndResume(id, { ...GO, confirm: true })
  assert.deepEqual(w.log, [])
  await w.service.pause(id)
  await w.service.activateAndResume(id, { ...GO, confirm: true })
  assert.equal(w.apify[TOKEN_B].schedules[0].isEnabled, true)
})

test('activar y continuar: con el tope alcanzado o sin confirmar la advertencia no cambia nada', async () => {
  const w = setup()
  const { id } = await w.create()
  const untouched = () => {
    assert.equal(w.get(O).is_active, true)
    assert.equal(w.apify[ENV.APIFY_TOKEN].schedules[0].isEnabled, true)
    assert.equal(w.apify[TOKEN_B].schedules[0].isEnabled, false)
  }
  w.apify[TOKEN_B].used = 4
  await assert.rejects(w.service.activateAndResume(id, { ...GO, confirm: true }), /tope mensual/)
  untouched()
  w.apify[TOKEN_B].used = 3.95
  await assert.rejects(w.service.activateAndResume(id, GO), (e: { code?: string }) => e.code === 'budget_warning')
  untouched()
  assert.equal((await w.service.activateAndResume(id, { ...GO, confirm: true })).ok, true)
})

test('activar y continuar: completa sola la preparación; si no puede, no cambia', async () => {
  let broken = true
  const w = setup({ fail: (u, m, p) => (broken && u === 'userB' && m === 'POST' && p === '/webhooks' ? 500 : undefined) })
  const { id } = await w.create()
  await assert.rejects(w.service.activateAndResume(id, { ...GO, confirm: true }), /HTTP 500/)
  assert.equal(w.get(O).is_active, true)
  broken = false
  assert.equal((await w.service.activateAndResume(id, { ...GO, confirm: true })).ok, true)
  assert.equal(w.apify[TOKEN_B].webhooks.length, 1)
})

test('activar y continuar: si falla la anterior no cambia; si falla la nueva, ninguna gasta', async () => {
  const first = setup({ fail: (u, m) => (u === 'userO' && m === 'PUT' ? 500 : undefined) })
  const a = await first.create()
  await assert.rejects(first.service.activateAndResume(a.id, { ...GO, confirm: true }), /no se pudo pausar/)
  assert.equal(first.get(O).is_active, true)
  assert.equal(first.apify[TOKEN_B].schedules[0].isEnabled, false)

  const second = setup({ fail: (u, m, p) => (u === 'userB' && m === 'PUT' && p.startsWith('/schedules') ? 500 : undefined) })
  const b = await second.create()
  const r = await second.service.activateAndResume(b.id, { ...GO, confirm: true })
  assert.deepEqual([r.ok, second.get(b.id).is_active], [false, true])
  assert.match(r.message, /sigue en pausa/)
  assert.equal(second.apify[ENV.APIFY_TOKEN].schedules[0].isEnabled, false)
  assert.equal(second.apify[TOKEN_B].schedules[0].isEnabled, false)
})

const EMPTY = { label: 'Vacía', token: TOKEN_B, authorized: true }

test('cuenta totalmente vacía: con el token queda la infraestructura completa y extrayendo', async () => {
  const w = setup()
  const b = w.apify[TOKEN_B]
  assert.deepEqual([b.tasks, b.webhooks, b.schedules], [[], [], []])

  const { id, problems, created } = await w.service.create(EMPTY, 'op@x.com')
  assert.deepEqual(problems, [])
  assert.deepEqual(created, ['Task con 2 grupos y máximo de 9 publicaciones por grupo', 'webhook hacia Renta Segura', 'horario'])
  // Registrar no enciende nada.
  assert.equal(b.schedules[0].isEnabled, false)
  const r = await w.service.activateAndResume(id, { ...GO, confirm: true })
  assert.equal(r.ok, true)

  const source = w.apify[ENV.APIFY_TOKEN]
  const [task] = b.tasks
  assert.equal(task.actId, source.tasks[0].actId)
  assert.deepEqual(task.input, source.tasks[0].input, 'mismos grupos, máximo por grupo y ventana')
  assert.deepEqual([b.webhooks[0].condition.actorTaskId, b.webhooks[0].requestUrl], [task.id, `https://renta/api/webhooks/apify?account=${id}`])
  assert.deepEqual(b.webhooks[0].eventTypes, ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED', 'ACTOR.RUN.TIMED_OUT', 'ACTOR.RUN.ABORTED'])
  assert.deepEqual([b.schedules[0].cronExpression, b.schedules[0].timezone, b.schedules[0].isEnabled], ['0 0 * * *', 'America/Tijuana', true])
  assert.deepEqual([w.get(id).monthly_budget_usd, w.get(id).auto_pause, w.get(id).is_active], [4, true, true])
  assert.equal(source.schedules[0].isEnabled, false, 'la anterior queda en pausa')
  // El webhook que recibirá las corridas valida con la cuenta y el secreto creados.
  const loaded = await loadAccount(w.store, { id }, ENV)
  assert.deepEqual([loaded?.ready, loaded?.taskId], [true, task.id])
  assert.equal(JSON.parse(b.webhooks[0].headersTemplate)['x-apify-secret'], loaded?.webhookSecret)
  assert.ok(!w.log.some((l) => l.includes('/runs')), 'nunca lanza una corrida')
})

test('cuenta vacía: copia la configuración aunque la activa ya no responda', async () => {
  const w = setup()
  const { id } = await w.create()
  await w.service.activate(id)
  delete w.apify[TOKEN_B]
  w.apify.tok_tercera_0000000000000 = { user: 'userC', used: 0, tasks: [], webhooks: [], schedules: [] }
  const c = await w.service.create({ ...EMPTY, token: 'tok_tercera_0000000000000' }, 'op@x.com')
  assert.deepEqual(c.problems, [])
  assert.equal((w.apify.tok_tercera_0000000000000.tasks[0].input.startUrls as unknown[]).length, 2)
})

test('cuenta a medias: solo rellena lo que falta y no pisa lo configurado', async () => {
  const w = setup()
  const b = w.apify[TOKEN_B]
  b.tasks.push({ id: 'mia', name: 'renta-segura-extraccion', actId: 'actor1', input: { resultsLimit: 5 } })
  const { id, problems, created } = await w.service.create(EMPTY, 'op@x.com')
  assert.deepEqual(problems, [])
  assert.deepEqual(b.tasks.map((t) => t.id), ['mia'])
  assert.deepEqual(b.tasks[0].input, { resultsLimit: 5, startUrls: ['g1', 'g2'], onlyPostsNewerThan: '1500 minutes' })
  assert.equal(created[0], 'configuración de la Task completada')
  // Vaciar los grupos se detecta y se repara al activar.
  b.tasks[0].input.startUrls = []
  assert.match((await w.service.check(id)).problems[0], /grupos de Facebook/)
  assert.equal((await w.service.activateAndResume(id, { ...GO, confirm: true })).ok, true)
  assert.deepEqual(b.tasks[0].input.startUrls, ['g1', 'g2'])
})

test('si borras la Task en Apify, se recrea y se reutiliza el horario que quedó suelto', async () => {
  const w = setup()
  const { id } = await w.create()
  const b = w.apify[TOKEN_B]
  b.tasks.length = 0
  b.webhooks.length = 0
  b.schedules[0].actions = []
  assert.match((await w.service.check(id)).problems[0], /ya no existe/)
  const r = await w.service.activateAndResume(id, { ...GO, confirm: true })
  assert.equal(r.ok, true)
  assert.match(r.message, /Se preparó: Task con 2 grupos/)
  assert.deepEqual([b.tasks.length, b.webhooks.length, b.schedules.length], [1, 1, 1])
})

test('cuenta vacía: si el Actor no está disponible no cambia nada y lo explica', async () => {
  const w = setup({ fail: (u, _m, p) => (u === 'userB' && p.startsWith('/acts/') ? 404 : undefined) })
  const { id, problems } = await w.service.create(EMPTY, 'op@x.com')
  assert.match(problems[0], /Actor de extracción no está disponible/)
  await assert.rejects(w.service.activateAndResume(id, { ...GO, confirm: true }), /Actor de extracción/)
  assert.equal(w.get(O).is_active, true)
  assert.equal(w.apify[ENV.APIFY_TOKEN].schedules[0].isEnabled, true)
})

test('cuenta vacía: una plantilla sin máximo por grupo nunca se copia sin límite', async () => {
  const w = setup()
  delete w.apify[ENV.APIFY_TOKEN].tasks[0].input.resultsLimit
  await w.service.create(EMPTY, 'op@x.com')
  assert.equal(w.apify[TOKEN_B].tasks[0].input.resultsLimit, 9)
})
