// Apify simulado con sus reglas documentadas, y un almacén en memoria con el
// mismo contrato que Supabase (bloqueo con caducidad y cambio de cuenta con cerco).
import assert from 'node:assert/strict'
import { createAccountService } from '../../lib/apify-sync/account-service.ts'
import { AccountStoreError, loadAccount, type AccountRow, type AccountStore, type Secrets } from '../../lib/apify-sync/accounts.ts'
import type { LedgerStore } from '../../lib/apify-sync/ledger.ts'
import { launchManual, type LaunchRequests } from '../../lib/apify-sync/launch.ts'
import { OPS_LOCK } from '../../lib/apify-sync/ops-lock.ts'
import { plannerStep, type PlannerDeps, type PlanRow, type PlanStore } from '../../lib/apify-sync/planner-service.ts'
import type { GroupPerformance } from '../../lib/apify-sync/planner.ts'
import type { FbGroup, Project } from '../../lib/apify-sync/project.ts'

export const O = 'id-original'
export const TOKEN_O = 'tok_original_0000000000000'
export const TOKEN_B = 'tok_negocio_00000000000000'
export const TOKEN_C = 'tok_tercera_00000000000000'
export const ENV = { APIFY_TOKEN: TOKEN_O, APIFY_TASK_ID: 'taskO', APIFY_WEBHOOK_SECRET: 'secO', APIFY_MONTHLY_BUDGET_USD: '4', APIFY_BUDGET_AUTOPAUSE: '1' }
export const G1 = 'https://www.facebook.com/groups/rentas'
export const G2 = 'https://www.facebook.com/groups/1529634007310057'

type Json = Record<string, any>
export interface World {
  user: string
  used: number
  limit: number
  tasks: Json[]
  webhooks: Json[]
  schedules: Json[]
  runs: Json[]
  /** Crédito incluido en el plan. */
  credits?: number
}
/** Fallo inyectado: código HTTP, 'antes' (corte sin ejecutar) o 'despues' (se ejecuta y se corta). */
export type Fault = number | 'antes' | 'despues' | undefined

/** Esquema real de apify/facebook-groups-scraper (build 0.0.425, 28/12/2026). */
export const SCHEMA = {
  required: ['startUrls'],
  properties: {
    startUrls: { type: 'array' },
    resultsLimit: { type: 'integer', minimum: 1 },
    viewOption: { type: 'string', enum: ['CHRONOLOGICAL', 'RECENT_ACTIVITY', 'TOP_POSTS', 'CHRONOLOGICAL_LISTINGS'] },
    onlyPostsNewerThan: { type: 'string', pattern: '^(\\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])(T[0-2]\\d:[0-5]\\d(:[0-5]\\d)?(\\.\\d+)?Z?)?$|^(\\d+) (minute|hour|day|week|month|year)s?$' },
  },
}

export const empty = (user: string): World => ({ user, used: 0, limit: 5, tasks: [], webhooks: [], schedules: [], runs: [] })

export function setup(o: { fault?: (user: string, method: string, path: string) => Fault; init?: boolean } = {}) {
  const apify: Record<string, World> = {
    [TOKEN_O]: {
      ...empty('userO'),
      used: 5,
      tasks: [{ id: 'taskO', name: 'original', actId: 'actor1', options: { build: 'latest', memoryMbytes: 4096 }, input: { startUrls: [{ url: `${G1}/?ref=share` }, { url: G2 }], resultsLimit: 9, onlyPostsNewerThan: '1500 minutes', viewOption: 'CHRONOLOGICAL', cookies: 'no-debe-copiarse' } }],
      webhooks: [{ id: 'whO', requestUrl: 'https://renta/api/webhooks/apify', condition: { actorId: 'actor1' }, eventTypes: ['ACTOR.RUN.SUCCEEDED'] }],
      schedules: [{ id: 'schO', name: 'diario', isEnabled: true, cronExpression: '0 0 * * *', timezone: 'UTC', actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: 'taskO' }] }],
    },
    [TOKEN_B]: empty('userB'),
    [TOKEN_C]: empty('userC'),
  }
  /** 28/12/2026, 8:00 en Tijuana. */
  const clock = { now: Date.parse('2026-12-28T16:00:00Z') }
  const cycle: { start: string; end?: string } = { start: '2026-12-28T00:00:00Z' }
  const actor: Json = { id: 'actor1', isPublic: true, actorPermissionLevel: 'LIMITED_PERMISSIONS' }
  const ctl = { fault: o.fault, seq: 0, configFails: false }
  const log: string[] = []

  const fetchImpl = async (url: string, init: RequestInit = {}) => {
    const token = String((init.headers as Json).Authorization).replace('Bearer ', '')
    assert.ok(!url.includes('tok_'), 'el token nunca va en la URL')
    const path = url.replace('https://api.apify.com/v2', '').split('?')[0]
    const method = init.method ?? 'GET'
    const w = apify[token]
    await new Promise((r) => setTimeout(r, 0))
    if (!w) return new Response('{}', { status: 401 })
    const fault = ctl.fault?.(w.user, method, path)
    if (fault === 'antes') throw new TypeError('fetch failed')
    if (typeof fault === 'number') return new Response('{}', { status: fault })
    const res = respond(w, method, path, url, init.body ? JSON.parse(String(init.body)) : undefined)
    if (fault === 'despues') throw new TypeError('conexión cortada')
    return res
  }

  function respond(w: World, method: string, path: string, url: string, body: Json | undefined): Response {
    const data = (d: unknown, status = 200) => Response.json({ data: d }, { status })
    const bad = (status: number, type: string) => Response.json({ error: { type, message: 'texto de Apify' } }, { status })
    const hasTask = (id: string) => w.tasks.some((t) => t.id === id)
    if (path === '/users/me') return data({ id: w.user, username: `nombre-${w.user}`, ...(w.credits === undefined ? {} : { plan: { monthlyUsageCreditsUsd: w.credits } }) })
    if (path === '/actor-runs') return data({ items: [...w.runs].reverse() })
    if (path === '/users/me/limits')
      return data({ monthlyUsageCycle: { startAt: cycle.start, endAt: cycle.end ?? new Date(Date.now() + 5 * 86_400_000).toISOString() }, limits: { maxMonthlyUsageUsd: w.limit }, current: { monthlyUsageUsd: w.used } })
    if (path === '/acts/actor1') return data(actor)
    if (path === '/acts/actor1/builds/default') return data({ inputSchema: JSON.stringify(SCHEMA) })
    if (path === '/actors/actor1/validate-input') return body?.startUrls?.length ? Response.json({ valid: true }) : bad(400, 'invalid-input')
    if (method !== 'GET') log.push(`${w.user} ${method} ${path}${body?.isEnabled === undefined ? '' : ` enabled=${body.isEnabled}`}`)
    const runs = path.match(/^\/actor-tasks\/([^/]+)\/runs$/)
    if (runs) {
      if (method === 'GET') return data({ items: [...w.runs].reverse() })
      if (!hasTask(runs[1])) return bad(404, 'record-not-found')
      const run = { id: `run${++ctl.seq}`, startedAt: new Date(clock.now).toISOString(), status: 'RUNNING', actorTaskId: runs[1], meta: { origin: 'API' }, input: body, cap: Number(new URL(url).searchParams.get('maxTotalChargeUsd')) }
      w.runs.push(run)
      return data(run, 201)
    }
    for (const [name, items] of [['actor-tasks', w.tasks], ['webhooks', w.webhooks], ['schedules', w.schedules]] as const) {
      if (path === `/${name}` && method === 'GET') return data({ items })
      if (path === `/${name}` && method === 'POST') {
        const b = body as Json
        if (name === 'actor-tasks' && b.actId !== 'actor1') return bad(404, 'record-not-found')
        if (name === 'webhooks' && !(b.eventTypes?.length && b.requestUrl && hasTask(b.condition?.actorTaskId))) return bad(400, 'invalid-input')
        if (name === 'schedules' && !(b.name && b.cronExpression && b.actions?.every((a: Json) => a.type === 'RUN_ACTOR_TASK' && hasTask(a.actorTaskId)))) return bad(400, 'invalid-input')
        if (b.name && items.some((x) => x.name === b.name)) return bad(409, 'actor-name-not-unique')
        const item = { id: `${name}-${w.user}-${++ctl.seq}`, ...structuredClone(b) }
        items.push(item)
        return data(item, 201)
      }
      const item = items.find((x) => path === `/${name}/${x.id}` || path === `/${name}/${x.id}/input`)
      if (item && path.endsWith('/input')) return Response.json(Object.assign(item.input, structuredClone(body)))
      if (item) return data(Object.assign(item, structuredClone(body)))
    }
    return bad(404, 'record-not-found')
  }

  // ---- Almacén ----
  const blank = {
    token_secret_id: null, task_id: null, apify_user_id: null, apify_username: null, authorization_confirmed_at: null, authorization_confirmed_by: null,
    authorization_ref: null, limits_managed: false, monthly_budget_usd: null, auto_pause: false, last_checked_at: null, last_check_ok: null, last_check_detail: null,
    usage_usd: null, usage_limit_usd: null, cycle_start: null, cycle_end: null, setup_status: 'ready' as const, setup_step: null, setup_error: null, setup_attempts: 0,
    setup_updated_at: null, synced_version: null,
  }
  const rows: AccountRow[] = [{ ...blank, id: O, label: 'Cuenta principal', is_original: true, is_active: true }]
  const vault = new Map<string, Secrets>()
  const db: { project: Project | null; source: string | null; deleted: Map<string, FbGroup>; initial: unknown; steps: string[]; appUrl: string | null } = { appUrl: null, project: null, source: null, deleted: new Map(), initial: null, steps: [] }
  const locks = new Map<string, { holder: string; expires: number }>()
  const get = (id: string) => rows.find((r) => r.id === id) as AccountRow
  const bump = () => db.project && (db.project.config.version += 1)
  const store: AccountStore = {
    list: async () => rows.map((r) => ({ ...r })),
    secrets: async (id) => vault.get(id) ?? null,
    create: async (a) => {
      if (rows.some((r) => r.label === a.label || r.apify_user_id === a.userId)) throw new AccountStoreError('x', { code: '23505' })
      const id = `id-${a.userId}`
      rows.push({ ...blank, id, label: a.label, is_original: false, is_active: false, token_secret_id: 's', task_id: a.taskId, apify_user_id: a.userId, apify_username: a.username, limits_managed: true, monthly_budget_usd: a.budgetUsd, auto_pause: a.autoPause, authorization_confirmed_at: 'hoy', authorization_confirmed_by: a.authorizedBy, authorization_ref: a.authorizationRef, setup_status: 'pending' })
      vault.set(id, { token: a.token, webhookSecret: a.webhookSecret })
      return id
    },
    setToken: async (id, v) => {
      vault.set(id, { token: v.token, webhookSecret: v.webhookSecret ?? vault.get(id)?.webhookSecret ?? '' })
      Object.assign(get(id), { token_secret_id: 's', apify_user_id: v.userId, ...(v.taskId ? { task_id: v.taskId } : {}) })
    },
    update: async (id, patch) => {
      if (patch.setup_step) db.steps.push(patch.setup_step)
      Object.assign(get(id), patch)
    },
    activate: async (id, from, lock) => {
      const held = locks.get(lock.name)
      if (held?.holder !== lock.holder || held.expires < Date.now()) throw new AccountStoreError('x', { code: '55P03' })
      if ((rows.find((r) => r.is_active)?.id ?? null) !== from) throw new AccountStoreError('x', { code: '40001' })
      rows.forEach((r) => (r.is_active = r.id === id))
    },
    remove: async (id) => void (rows.splice(rows.indexOf(get(id)), 1), vault.delete(id)),
    history: async () => [],
    acquireLock: async (name, holder, ttl) => {
      const held = locks.get(name)
      if (held && held.holder !== holder && held.expires > Date.now()) return false
      locks.set(name, { holder, expires: Date.now() + ttl * 1000 })
      return true
    },
    releaseLock: async (name, holder) => void (locks.get(name)?.holder === holder && locks.delete(name)),
    project: async () => structuredClone(db.project),
    initProject: async (p) => {
      if (db.project) return
      db.initial = p.initialState
      db.source = p.sourceAccountId
      db.project = { config: { ...structuredClone(p.config), version: 1, restored_at: null, planner_enabled: false, run_hour: 7, exploration_share: 0.15, recovery_share: 0.1, overhead_usd_per_post: 0 }, groups: p.groups.map((g) => ({ group_key: g.key, url: g.url, name: null, status: 'active', results_limit: null, priority: 2 })) }
    },
    backup: async () => (db.initial ? { sourceAccountId: db.source, state: structuredClone(db.initial) as Json } : null),
    setRestored: async (on) => void (((db.project as Project).config.restored_at = on ? 'hoy' : null), bump()),
    updateConfig: async (patch) => {
      if (ctl.configFails) throw new AccountStoreError('x', { code: '57014' })
      const { app_url, ...rest } = structuredClone(patch)
      if (app_url) db.appUrl = app_url
      Object.assign((db.project as Project).config, rest)
      // Como el disparador real: encender el plan o cambiar la hora no exige sincronizar.
      if (!('planner_enabled' in rest || 'run_hour' in rest)) bump()
    },
    putGroup: async (g) => {
      const p = db.project as Project
      p.groups = [...p.groups.filter((x) => x.group_key !== g.key), { group_key: g.key, url: g.url, name: g.name, status: 'active', results_limit: g.resultsLimit, priority: 2 }]
      bump()
    },
    updateGroup: async (key, { deleted_at, ...patch }) => {
      const p = db.project as Project
      if (deleted_at) p.groups = p.groups.filter((x) => x.group_key !== key)
      else Object.assign(p.groups.find((x) => x.group_key === key) as FbGroup, patch)
      bump()
    },
    groupHistory: async () => [],
    performance: async () => performance,
  }
  const service = createAccountService({ store, env: ENV, baseUrl: 'https://renta/', newSecret: () => 'secreto-nuevo', fetchImpl, usdPerPost: async () => 0.007, committedUsd: async (id) => launchRequests.committedUsd(id), ledger: { openReserves: (id) => ledger.openReserves(id), knownRuns: (x) => ledger.knownRuns(x), link: (a, b) => ledger.link(a, b), observeCost: (a, b, c) => ledger.observeCost(a, b, c), settle: (x) => ledger.settle(x), fail: (x) => ledger.fail(x) } })
  const connect = (token = TOKEN_B, over: Json = {}) => service.connect({ token, authorized: true, ...over }, 'op@x.com')

  // ---- Planificador ----
  const performance: GroupPerformance[] = []
  const plans: PlanRow[] = []
  const gaps = new Map<string, string>()
  const planStore: PlanStore = {
    plan: async (date) => plans.find((p) => p.plan_date === date) ?? null,
    createPlan: async ({ account_id: _account, ...p }) => {
      if (plans.some((x) => x.plan_date === p.plan_date)) return null
      plans.push({ id: `plan${plans.length + 1}`, ...structuredClone(p) })
      return plans[plans.length - 1]
    },
    savePlan: async (id, patch) => void Object.assign(plans.find((p) => p.id === id) as object, structuredClone(patch)),
    finishPlan: async (id, status, reason) => void Object.assign(plans.find((p) => p.id === id) as object, { status, reason }),
    planRequests: async (id) => requests.filter((r) => r.plan?.id === id).map((r) => ({ batch: r.plan?.batch as number, started: r.status !== 'failed', finished: Boolean(r.done) || r.status === 'failed', created_at: new Date(r.at).toISOString() })),
    gaps: async () => gaps,
  }

  // ---- Lanzamientos ----
  const requests: Array<{ id: string; kind: string; accountId: string | null; status: string; runId?: string; input: Json; done?: boolean; max?: number; plan?: { id: string; batch: number }; at: number; settled?: boolean; cost?: number; since?: string; other: number; usage: number }> = []
  const launchRequests: LaunchRequests = {
    create: async (r) => {
      if (r.plan && requests.some((q) => q.plan?.id === r.plan?.id && q.plan?.batch === r.plan?.batch)) throw new AccountStoreError('x', { code: '23505' })
      // Como la barrera de la base.
      if (r.kind !== 'manual' && !db.project?.config.planner_enabled) throw new AccountStoreError('x', { code: '55000' })
      requests.push({ id: `req${requests.length + 1}`, kind: r.kind, accountId: r.accountId, status: 'launching', input: r.input, max: r.maxCostUsd, other: r.otherUsd, usage: r.usageUsd, plan: r.plan, at: clock.now })
      return `req${requests.length}`
    },
    link: async (id, runId) => void Object.assign(requests.find((r) => r.id === id) as object, { status: 'linked', runId }),
    fail: async (id) => void Object.assign(requests.find((r) => r.id === id) as object, { status: 'failed' }),
    manualInProgress: async () => requests.some((r) => r.kind === 'manual' && r.status !== 'failed' && !r.done),
    committedUsd: async (accountId) => requests.filter((r) => r.accountId === accountId && r.status !== 'failed' && !r.settled).reduce((n, r) => n + (r.max ?? 0), 0),
  }
  const req = (id: string) => requests.find((r) => r.id === id) as (typeof requests)[number]
  const ledger: LedgerStore = {
    openReserves: async (accountId) => requests.filter((r) => r.accountId === accountId && r.status !== 'failed' && !r.settled).map((r) => ({ id: r.id, runId: r.runId ?? null, createdAt: new Date(r.at).toISOString(), costUsd: r.cost ?? null, costSince: r.since ?? null, otherUsd: r.other, usageUsd: r.usage })),
    knownRuns: async (ids) => new Set(requests.flatMap((r) => (r.runId && ids.includes(r.runId) ? [r.runId] : []))),
    link: async (id, runId) => launchRequests.link(id, runId),
    observeCost: async (id, cost, since) => void Object.assign(req(id), { cost, since }),
    settle: async (ids) => ids.forEach((id) => (req(id).settled = true)),
    fail: async (id) => launchRequests.fail(id),
  }
  /** Termina las corridas en curso: `reflect` = Apify ya las suma al consumo mensual. */
  const finishRuns = (token: string, usd: number | ((run: Json) => number), reflect = true) => {
    for (const run of apify[token].runs.filter((r) => r.status === 'RUNNING')) {
      const cost = typeof usd === 'number' ? usd : usd(run)
      Object.assign(run, { status: 'SUCCEEDED', finishedAt: new Date(clock.now).toISOString(), usageTotalUsd: cost })
      if (reflect) apify[token].used += cost
      requests.filter((r) => r.runId === run.id).forEach((r) => (r.done = true))
    }
  }
  const deps = {
    lock: store, activeAccount: () => loadAccount(store, 'active', ENV), resolveTaskId: async (a: { taskId: string }) => a.taskId, requests: launchRequests, ledger, now: () => clock.now,
    usdPerPost: async () => 0.007, fetchImpl, project: () => service.project(), assertDeliverable: service.assertDeliverable,
  }
  const plannerDeps: PlannerDeps = { ...deps, store, plans: planStore }
  return {
    performance, clock, cycle, plans, gaps, plannerDeps, finishRuns, ledger, launchRequests,
    step: () => plannerStep(plannerDeps, clock.now),
    plannerOn: () => Boolean(db.project?.config.planner_enabled),
    apify, actor, ctl, log, rows, vault, db, locks, store, service, connect, get, requests,
    manual: (over: { from?: string; confirm?: boolean } = {}) => launchManual(deps, { confirm: true, ...over }),
    enabled: (token: string) => apify[token].schedules.map((s) => s.isEnabled),
    holdLock: (ms: number) => locks.set(OPS_LOCK, { holder: 'otro', expires: Date.now() + ms }),
  }
}
