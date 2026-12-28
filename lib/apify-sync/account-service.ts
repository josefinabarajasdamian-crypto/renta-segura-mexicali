// Operaciones del panel sobre las cuentas de Apify. Sin Next ni Supabase
// directos: recibe el almacén y el fetch, para probarlo de punta a punta.
import { AccountStoreError, accountLimits, resolveAccount, type AccountRow, type AccountStore, type ApifyAccount, type Env } from './accounts.ts'
import { assertCanResume, ControlError, createApifyCall, createApifyControl, defaultBudgetUsd, evaluateBudget, launchBlockReason, remainingUsd, type FetchLike, type MonthlyUsage } from './control.ts'
import { createPausedSchedule, ensureTask, ensureWebhook, findTask, originalWebhookProblem, readIdentity, readTaskTemplate, taskInputProblem, webhookProblem, webhookUrl, type TaskTemplate } from './provision.ts'

export interface ServiceDeps {
  store: AccountStore
  env: Env
  /** Dominio público de producción, para el webhook. */
  baseUrl: string
  newSecret: () => string
  fetchImpl?: FetchLike
}

export interface AccountView {
  id: string
  label: string
  isOriginal: boolean
  isActive: boolean
  credentials: 'panel' | 'vercel'
  username: string | null
  taskId: string | null
  budgetUsd: number | null
  autoPause: boolean
  limitsFrom: 'panel' | 'vercel'
  authorization: { at: string; by: string | null; ref: string | null } | null
  usage: { usedUsd: number; limitUsd: number | null; remainingUsd: number | null; cycleEnd: string | null; stale: boolean; checkedAt: string | null } | null
  connection: { ok: boolean | null; detail: string | null; checkedAt: string | null }
  /** null = sin Schedule o Apify no respondió. */
  scheduleEnabled: boolean | null
  blocked: string | null
}

const num = (v: number | string | null) => (v === null ? null : Number(v))
const reason = (err: unknown) => (err instanceof Error ? err.message : 'error desconocido')
const badToken = (err: unknown) => err instanceof ControlError && (err.apifyStatus === 401 || err.apifyStatus === 403)

function explain(err: unknown): string {
  return badToken(err) ? 'Apify rechazó el token: no es válido, venció o no tiene permisos.' : reason(err)
}

/** Traduce los errores de la base a mensajes para el operador. */
export function toControlError(err: unknown): ControlError {
  if (err instanceof ControlError) return err
  if (err instanceof AccountStoreError) {
    if (err.code === '23505') return new ControlError('Ya existe una cuenta con ese nombre o con ese usuario de Apify.')
    if (err.code === 'P0002') return new ControlError('La cuenta ya no existe.', 404)
    if (err.code === '55000') return new ControlError('No se puede eliminar la cuenta original ni la que está activa.')
    if (['42P01', '42703', 'PGRST202', 'PGRST205'].includes(err.code ?? '')) {
      return new ControlError('Falta aplicar la migración de cuentas (20261227120000_apify_accounts.sql) en Supabase.', 503)
    }
    return new ControlError('No se pudo acceder a la base de datos.', 502)
  }
  return new ControlError('No se pudo completar la operación.', 502)
}

// ---- Validación de lo que llega del panel --------------------------------

export function parseLabel(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s || s.length > 60) throw new ControlError('Escribe un nombre de 1 a 60 caracteres.', 400)
  return s
}

export function parseToken(v: unknown): string {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(s)) throw new ControlError('El token no tiene un formato válido.', 400)
  return s
}

/** null = sin tope. */
export function parseBudget(v: unknown): number | null {
  if (v === null) return null
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0.01 || v > 10_000) {
    throw new ControlError('El tope debe ser un número entre 0.01 y 10,000 USD, o quedar vacío.', 400)
  }
  return Math.round(v * 100) / 100
}

function parseTaskId(v: unknown): string | null {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string' || !/^[A-Za-z0-9_~.-]{1,120}$/.test(v.trim())) throw new ControlError('El ID de la Task no es válido.', 400)
  return v.trim()
}

export function createAccountService({ store, env, baseUrl, newSecret, fetchImpl }: ServiceDeps) {
  const call = (token: string, timeoutMs = 20_000) => createApifyCall(token, { fetchImpl, timeoutMs })
  const controlFor = (a: ApifyAccount, timeoutMs = 20_000) => createApifyControl(a.token, a.taskId, { fetchImpl, timeoutMs })

  async function find(id: string): Promise<{ row: AccountRow; rows: AccountRow[] }> {
    const rows = await store.list()
    const row = rows.find((r) => r.id === id)
    if (!row) throw new ControlError('La cuenta ya no existe.', 404)
    return { row, rows }
  }
  const resolve = async (row: AccountRow) => resolveAccount(row, row.token_secret_id ? await store.secrets(row.id) : null, env)

  const saveUsage = (id: string, u: MonthlyUsage) =>
    store.update(id, { usage_usd: u.usedUsd, usage_limit_usd: u.limitUsd, cycle_start: u.cycleStart, cycle_end: u.cycleEnd })

  /** Valida el token, la Task, el webhook y el Schedule, y guarda el resultado. */
  async function check(id: string): Promise<{ ok: boolean; problems: string[] }> {
    const { row } = await find(id)
    const account = await resolve(row)
    const problems = [...account.problems]
    if (account.token) {
      const api = call(account.token)
      const identity = await readIdentity(api).catch((err) => {
        problems.push(explain(err))
        return null
      })
      if (identity && row.apify_user_id && row.apify_user_id !== identity.id) {
        problems.push(`El token es de otra cuenta de Apify (${identity.username}).`)
      } else if (identity) {
        if (row.apify_user_id !== identity.id || row.apify_username !== identity.username) {
          await store.update(id, { apify_user_id: identity.id, apify_username: identity.username })
        }
        const control = controlFor(account)
        await control.monthlyUsage().then((u) => saveUsage(id, u)).catch((err) => problems.push(`Consumo: ${explain(err)}`))
        if (account.taskId) {
          try {
            const taskId = await findTask(api, account.taskId)
            if (!taskId) problems.push('La Task ya no existe en Apify.')
            else {
              const [input, webhook, schedules] = await Promise.all([
                taskInputProblem(api, taskId),
                row.is_original ? originalWebhookProblem(api, taskId) : webhookProblem(api, taskId, webhookUrl(baseUrl, id)),
                createApifyControl(account.token, taskId, { fetchImpl }).listTaskSchedules(),
              ])
              if (input) problems.push(input)
              if (webhook) problems.push(webhook)
              if (schedules.length === 0) problems.push('Falta el Schedule de la extracción.')
            }
          } catch (err) {
            problems.push(`Task: ${explain(err)}`)
          }
        }
      }
    }
    await store.update(id, {
      last_checked_at: new Date().toISOString(),
      last_check_ok: problems.length === 0,
      last_check_detail: problems.join(' ').slice(0, 500) || null,
    })
    return { ok: problems.length === 0, problems }
  }

  /**
   * Configuración de extracción del proyecto. Se lee de la cuenta activa; si no
   * se puede, de la original o de cualquier otra ya conectada.
   */
  async function projectTemplate(id: string, rows: AccountRow[]): Promise<TaskTemplate> {
    const rank = (r: AccountRow) => (r.is_active ? 0 : r.is_original ? 1 : 2)
    const sources = rows.filter((r) => r.id !== id).sort((a, b) => rank(a) - rank(b))
    const failures: string[] = []
    for (const source of sources) {
      try {
        const from = await resolve(source)
        if (!from.ready) throw new ControlError(from.problems.join(', '))
        return await readTaskTemplate(call(from.token), from.taskId, await controlFor(from).listTaskSchedules())
      } catch (err) {
        failures.push(`"${source.label}": ${explain(err)}`)
      }
    }
    throw new ControlError(`No se pudo leer la configuración de extracción del proyecto. ${failures.join(' ')}`)
  }

  /**
   * Crea en Apify lo que falte, también en una cuenta vacía: Task (Actor,
   * grupos y máximos), webhook y Schedule en pausa. No lanza nada ni gasta.
   */
  async function prepare(id: string): Promise<{ ok: boolean; problems: string[]; created: string[] }> {
    const { row, rows } = await find(id)
    if (row.is_original) return { ...(await check(id)), created: [] }
    const secrets = await store.secrets(id)
    if (!secrets) throw new ControlError('Las credenciales no están disponibles. Vuelve a guardar el token.')
    const api = call(secrets.token, 40_000)
    let cached: Promise<TaskTemplate> | null = null
    const template = () => (cached ??= projectTemplate(id, rows))
    const created: string[] = []
    const taskId = await ensureTask(api, row.task_id, template, created)
    if (taskId !== row.task_id) await store.update(id, { task_id: taskId })
    await ensureWebhook(api, taskId, webhookUrl(baseUrl, id), secrets.webhookSecret, created)
    const schedules = await createApifyControl(secrets.token, taskId, { fetchImpl }).listTaskSchedules()
    if (schedules.length === 0) await createPausedSchedule(api, taskId, (await template()).schedule, created)
    return { ...(await check(id)), created }
  }

  async function assertNewUser(rows: AccountRow[], userId: string) {
    for (const r of rows) {
      if (r.apify_user_id === userId) throw new ControlError(`Esa cuenta de Apify ya está registrada como "${r.label}". Elígela en el selector.`)
      if (r.apify_user_id) continue
      // La original aún no se ha identificado: se compara en vivo.
      const known = await resolve(r)
      const identity = known.token ? await readIdentity(call(known.token)).catch(() => null) : null
      if (identity?.id === userId) throw new ControlError(`Esa cuenta de Apify ya está registrada como "${r.label}". Elígela en el selector.`)
    }
  }

  /** Presupuesto predeterminado, sin pasar del máximo que permite el plan de esa cuenta. */
  async function proposedBudget(rows: AccountRow[], token: string): Promise<number> {
    const base = defaultBudgetUsd(rows.map((r) => ({ isActive: r.is_active, isOriginal: r.is_original, budgetUsd: accountLimits(r, env).budgetUsd })))
    const usage = await createApifyControl(token, '', { fetchImpl, timeoutMs: 20_000 }).monthlyUsage().catch(() => null)
    return usage?.limitUsd ? Math.min(base, usage.limitUsd) : base
  }

  /** Pausa la cuenta activa y cambia a `row`, ya comprobada. Devuelve un aviso, o ''. */
  async function switchTo(row: AccountRow, rows: AccountRow[]): Promise<string> {
    const previous = rows.find((r) => r.is_active)
    let note = ''
    if (previous) {
      const from = await resolve(previous)
      try {
        if (!from.token || !from.taskId) throw new ControlError('sin credenciales', 502, 401)
        await controlFor(from).setEnabled(false)
      } catch (err) {
        if (badToken(err)) {
          note = ` No se pudo pausar "${previous.label}" porque su token ya no sirve: revisa en Apify que su Schedule esté apagado.`
        } else if (!(err instanceof ControlError && err.status === 404 && err.apifyStatus === undefined)) {
          throw new ControlError(`No se cambió de cuenta: no se pudo pausar "${previous.label}" (${reason(err)}).`, 502)
        }
      }
    }
    await store.activate(row.id)
    return note
  }

  return {
    check,
    prepare,

    async create(input: Record<string, unknown>, email: string): Promise<{ id: string; problems: string[]; created: string[] }> {
      const label = parseLabel(input.label)
      const token = parseToken(input.token)
      // Sin indicarlo se usa el presupuesto predeterminado; null = sin tope.
      const chosenBudget = input.budgetUsd === undefined ? undefined : parseBudget(input.budgetUsd)
      const taskId = parseTaskId(input.taskId)
      if (input.authorized !== true) {
        throw new ControlError('Confirma que Apify autorizó esta cuenta adicional.', 400)
      }
      const identity = await readIdentity(call(token)).catch((err) => {
        throw new ControlError(explain(err), 400)
      })
      const rows = await store.list()
      await assertNewUser(rows, identity.id)
      const budgetUsd = chosenBudget === undefined ? await proposedBudget(rows, token) : chosenBudget
      const id = await store.create({
        label,
        token,
        webhookSecret: newSecret(),
        taskId,
        userId: identity.id,
        username: identity.username,
        budgetUsd,
        autoPause: input.autoPause !== false,
        authorizedBy: email,
        authorizationRef: typeof input.authorizationRef === 'string' ? input.authorizationRef.slice(0, 200) : '',
      })
      // La cuenta ya quedó guardada: si la preparación falla se reintenta al activarla.
      try {
        const { problems, created } = await prepare(id)
        return { id, problems, created }
      } catch (err) {
        const detail = err instanceof ControlError ? explain(err) : reason(err)
        await store.update(id, { last_checked_at: new Date().toISOString(), last_check_ok: false, last_check_detail: detail.slice(0, 500) })
        return { id, problems: [detail], created: [] }
      }
    },

    async update(id: string, input: Record<string, unknown>): Promise<void> {
      const { row } = await find(id)
      const label = input.label === undefined ? undefined : parseLabel(input.label)
      const limits =
        input.budgetUsd === undefined && input.autoPause === undefined
          ? null
          : {
              limits_managed: true,
              monthly_budget_usd: input.budgetUsd === undefined ? accountLimits(row, env).budgetUsd : parseBudget(input.budgetUsd),
              auto_pause: input.autoPause === undefined ? accountLimits(row, env).autoPause : input.autoPause === true,
            }
      if (input.token !== undefined && input.token !== '') {
        const token = parseToken(input.token)
        const identity = await readIdentity(call(token)).catch((err) => {
          throw new ControlError(explain(err), 400)
        })
        const current = await resolve(row)
        const knownId = row.apify_user_id ?? (current.token ? (await readIdentity(call(current.token)).catch(() => null))?.id : null)
        if (knownId && knownId !== identity.id) {
          throw new ControlError(`Ese token es de otra cuenta de Apify (${identity.username}). Regístrala como cuenta nueva para no mezclar historiales.`)
        }
        if (!row.token_secret_id && (!current.taskId || !current.webhookSecret)) {
          throw new ControlError(`Faltan datos de la cuenta original en Vercel: ${current.problems.join(', ')}.`)
        }
        await store.setToken(id, {
          token,
          webhookSecret: row.token_secret_id ? null : current.webhookSecret,
          taskId: row.token_secret_id ? null : current.taskId,
          userId: identity.id,
          username: identity.username,
        })
      }
      if (label !== undefined || limits) await store.update(id, { ...(label === undefined ? {} : { label }), ...(limits ?? {}) })
    },

    /**
     * Cambia la cuenta activa. Primero pausa la anterior (si no se puede, no
     * cambia nada: habría dos gastando). No reactiva la nueva.
     */
    async activate(id: string): Promise<{ message: string }> {
      const { row, rows } = await find(id)
      if (row.is_active) return { message: `"${row.label}" ya es la cuenta activa.` }
      const { ok, problems } = await check(id)
      if (!ok) throw new ControlError(`No se cambió de cuenta. ${problems.join(' ')}`)
      const note = await switchTo(row, rows)
      const schedules = await controlFor(await resolve(row)).listTaskSchedules().catch(() => [])
      const state = schedules.some((s) => s.enabled) ? 'Su extracción programada está ACTIVA.' : 'Su extracción está en pausa: reactívala cuando quieras.'
      return { message: `Cuenta activa: "${row.label}". ${state}${note}` }
    },

    /**
     * "Conectar y activar": comprueba la cuenta, completa lo que le
     * falte, revisa el presupuesto, pausa la anterior, cambia y reactiva. Todo
     * lo que puede fallar va antes del cambio; si lo último que falla es
     * reactivar, ninguna cuenta queda gastando.
     */
    async activateAndResume(id: string, o: { usdPerPost: number; confirm: boolean }): Promise<{ ok: boolean; message: string; nextRunAt: string | null }> {
      let state = await check(id)
      let added = ''
      if (!state.ok && !(await find(id)).row.is_original) {
        const prepared = await prepare(id)
        state = prepared
        if (prepared.created.length > 0) added = ` Se preparó: ${prepared.created.join(', ')}.`
      }
      if (!state.ok) throw new ControlError(`No se activó la cuenta. ${state.problems.join(' ')}`)
      const { row, rows } = await find(id)
      const control = controlFor(await resolve(row), 30_000)
      await assertCanResume(accountLimits(row, env), control, o.usdPerPost, o.confirm)
      const note = row.is_active ? '' : await switchTo(row, rows)
      try {
        await control.setEnabled(true)
      } catch (err) {
        return { ok: false, nextRunAt: null, message: `"${row.label}" es la cuenta activa, pero su extracción sigue en pausa: ${reason(err)}. Vuelve a intentarlo.${note}` }
      }
      const schedules = await control.listTaskSchedules().catch(() => [])
      return { ok: true, nextRunAt: schedules.find((s) => s.enabled)?.nextRunAt ?? null, message: `Extracción activa con "${row.label}".${added}${note}` }
    },

    /** Pausa la extracción de cualquier cuenta (p. ej. una inactiva que quedó encendida). */
    async pause(id: string): Promise<{ message: string }> {
      const { row } = await find(id)
      const account = await resolve(row)
      if (!account.ready) throw new ControlError(`"${row.label}" no está lista: ${account.problems.join(', ')}`)
      const { changed } = await controlFor(account).setEnabled(false)
      return { message: changed.length > 0 ? `Extracción de "${row.label}" en pausa.` : `"${row.label}" ya estaba en pausa.` }
    },

    async remove(id: string): Promise<{ message: string }> {
      const { row } = await find(id)
      if (row.is_original) throw new ControlError('La cuenta original no se puede eliminar.')
      if (row.is_active) throw new ControlError('Activa otra cuenta antes de eliminar esta.')
      const account = await resolve(row)
      let note = ' En Apify conserva su Task y su Schedule, en pausa.'
      if (account.token && account.taskId) {
        try {
          await controlFor(account).setEnabled(false)
        } catch (err) {
          if (badToken(err)) note = ' No se pudo pausar en Apify porque el token ya no sirve: apaga su Schedule allí.'
          else if (!(err instanceof ControlError && err.status === 404 && err.apifyStatus === undefined)) {
            throw new ControlError(`No se eliminó: no se pudo pausar su extracción en Apify (${reason(err)}).`, 502)
          }
        }
      }
      await store.remove(id)
      return { message: `Cuenta "${row.label}" eliminada. Su historial se conserva.${note}` }
    },

    /** Todas las cuentas con su consumo al momento. Nunca incluye credenciales. */
    async list(): Promise<AccountView[]> {
      const rows = await store.list()
      return Promise.all(
        rows.map(async (row): Promise<AccountView> => {
          const account = await resolve(row).catch(() => null)
          let live: MonthlyUsage | null = null
          let liveError: string | null = null
          let scheduleEnabled: boolean | null = null
          if (account?.token) {
            const control = controlFor(account, 7_000)
            const [usage, schedules] = await Promise.all([
              control.monthlyUsage().catch((err) => {
                liveError = explain(err)
                return null
              }),
              account.taskId ? control.listTaskSchedules().catch(() => null) : null,
            ])
            live = usage
            if (usage) await saveUsage(row.id, usage).catch(() => undefined)
            if (schedules && schedules.length > 0) scheduleEnabled = schedules.some((s) => s.enabled)
          }
          const saved = num(row.usage_usd)
          const usage = live ?? (saved === null ? null : { usedUsd: saved, limitUsd: num(row.usage_limit_usd), cycleStart: row.cycle_start, cycleEnd: row.cycle_end })
          const limits = accountLimits(row, env)
          const budget = evaluateBudget(limits, usage)
          const problem = account && account.problems.length > 0 ? account.problems.join(', ') : liveError
          return {
            id: row.id,
            label: row.label,
            isOriginal: row.is_original,
            isActive: row.is_active,
            credentials: row.token_secret_id ? 'panel' : 'vercel',
            username: row.apify_username,
            taskId: account?.taskId || null,
            budgetUsd: limits.budgetUsd,
            autoPause: limits.autoPause,
            limitsFrom: row.limits_managed ? 'panel' : 'vercel',
            authorization: row.authorization_confirmed_at
              ? { at: row.authorization_confirmed_at, by: row.authorization_confirmed_by, ref: row.authorization_ref }
              : null,
            usage: usage && {
              usedUsd: usage.usedUsd,
              limitUsd: usage.limitUsd,
              remainingUsd: remainingUsd(budget),
              cycleEnd: usage.cycleEnd,
              stale: !live,
              checkedAt: live ? new Date().toISOString() : row.last_checked_at,
            },
            connection: problem
              ? { ok: false, detail: problem, checkedAt: new Date().toISOString() }
              : { ok: row.last_check_ok ?? (live ? true : null), detail: row.last_check_detail, checkedAt: row.last_checked_at },
            scheduleEnabled,
            blocked: launchBlockReason(limits, evaluateBudget(limits, live)),
          }
        }),
      )
    },
  }
}
