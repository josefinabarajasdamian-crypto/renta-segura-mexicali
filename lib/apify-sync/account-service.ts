// Centro de control de la extracción: cuentas de Apify, configuración y grupos
// del proyecto. Supabase manda; Apify solo ejecuta. Sin Next ni Supabase
// directos: recibe el almacén y el fetch, para probarlo de punta a punta.
//
// Todo lo que cambia algo corre con el bloqueo de operaciones (ops-lock.ts), así
// que un cambio de cuenta, una sincronización y un lanzamiento nunca se cruzan.
import { AccountStoreError, accountLimits, resolveAccount, type AccountPatch, type AccountRow, type AccountStore, type ApifyAccount, type Env, type GroupHistory } from './accounts.ts'
import {
  assertBudget, ControlError, createApifyCall, createApifyControl, DEFAULT_RESULTS_LIMIT, defaultBudgetUsd, evaluateBudget, intervalMinutesFromCron,
  isIntervalHours, isResultsLimit, launchBlockReason, remainingUsd, windowMinutesForInterval, type FetchLike, type MonthlyUsage,
} from './control.ts'
import { reconcile, type LedgerStore } from './ledger.ts'
import { OPS_LOCK, withOpsLock } from './ops-lock.ts'
import { activeGroups, type InputSchema, desiredState, groupLimit, inputErrors, parseGroupUrl, pickSchemaFields, runInputs, type FbGroup, type Project } from './project.ts'
import { CHUNK, type GroupPerformance } from './planner.ts'
import { applyDesired, ensureTask, ensureWebhook, findTask, inspect, loadActorSchema, readIdentity, validateInputs, webhookProblem, webhookUrl } from './provision.ts'

export interface ServiceDeps {
  store: AccountStore
  env: Env
  /** Dominio público de producción, para el webhook. */
  baseUrl: string
  newSecret: () => string
  fetchImpl?: FetchLike
  /** Costo medido por publicación. */
  usdPerPost: () => Promise<number>
  /** Reservas de esa cuenta aún sin conciliar. */
  committedUsd: (accountId: string) => Promise<number>
  ledger: LedgerStore
}

/** Una comprobación de la verificación en seco. */
export interface VerifyLine {
  label: string
  ok: boolean
  detail: string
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
  usage: { usedUsd: number; limitUsd: number | null; remainingUsd: number | null; reservedUsd: number; cycleEnd: string | null; stale: boolean; checkedAt: string | null } | null
  connection: { ok: boolean | null; detail: string | null; checkedAt: string | null }
  /** Extrae: el planificador en la activa, un horario de Apify en las demás. null = sin datos. */
  scheduleEnabled: boolean | null
  blocked: string | null
  /** Quedó a medias o hay cambios sin llevar a Apify: el panel lo retoma solo. */
  needsAttention: boolean
}

export interface GroupView extends FbGroup {
  performance: GroupPerformance | null
  /** Costo por propiedad útil de los últimos 30 días. */
  usdPerUseful: number | null
  history: GroupHistory | null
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
    if (err.code === '55P03' || err.code === '40001') return new ControlError('Otra operación cambió la cuenta activa. No se activó nada; actualiza y vuelve a intentarlo.')
    if (['42P01', '42703', 'PGRST202', 'PGRST205'].includes(err.code ?? '')) {
      return new ControlError('Falta aplicar la migración de cuentas (20261227120000, 20261228120000 y 20261229120000) en Supabase.', 503)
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

function parseGroupName(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  if (s.length > 80) throw new ControlError('El nombre del grupo admite hasta 80 caracteres.', 400)
  return s || null
}

function parseGroupLimit(v: unknown): number | null {
  if (v === null || v === undefined) return null
  if (!isResultsLimit(v)) throw new ControlError('El máximo de publicaciones debe estar entre 1 y 100.', 400)
  return v
}

function parsePriority(v: unknown): 1 | 2 | 3 {
  if (v !== 1 && v !== 2 && v !== 3) throw new ControlError('La prioridad no es válida.', 400)
  return v
}

const HOUR = 3_600_000
/** Reintentos automáticos de una preparación fallida; después espera al operador. */
const MAX_AUTO_ATTEMPTS = 5

export function createAccountService({ store, env, baseUrl, newSecret, fetchImpl, usdPerPost, committedUsd, ledger }: ServiceDeps) {
  const call = (token: string, timeoutMs = 25_000) => createApifyCall(token, { fetchImpl, timeoutMs })
  const controlFor = (token: string, taskId: string, timeoutMs = 25_000) => createApifyControl(token, taskId, { fetchImpl, timeoutMs })
  const locked = <T>(work: (holder: string) => Promise<T>) => withOpsLock(store, work)

  async function find(id: string): Promise<{ row: AccountRow; rows: AccountRow[] }> {
    const rows = await store.list()
    const row = rows.find((r) => r.id === id)
    if (!row) throw new ControlError('La cuenta ya no existe.', 404)
    return { row, rows }
  }
  const resolve = async (row: AccountRow) => resolveAccount(row, row.token_secret_id ? await store.secrets(row.id) : null, env)

  /** ID real de la Task: APIFY_TASK_ID puede venir como "usuario~nombre". */
  async function realTaskId(account: ApifyAccount): Promise<string> {
    if (!account.taskId.includes('~')) return account.taskId
    const task = await findTask(call(account.token), account.taskId)
    if (!task) throw new ControlError('La Task de la cuenta ya no existe en Apify.')
    return task.id
  }

  const saveUsage = (id: string, u: MonthlyUsage) =>
    store.update(id, { usage_usd: u.usedUsd, usage_limit_usd: u.limitUsd, cycle_start: u.cycleStart, cycle_end: u.cycleEnd })

  // ---- Configuración del proyecto ----------------------------------------

  /**
   * La configuración central. La primera vez se toma de la Task que ya está en
   * uso, validada contra el esquema oficial del Actor; desde entonces no depende
   * de ninguna cuenta.
   */
  async function project(by = 'inicialización'): Promise<Project> {
    const saved = await store.project()
    if (saved) return saved
    const rows = await store.list()
    const rank = (r: AccountRow) => (r.is_active ? 0 : r.is_original ? 1 : 2)
    const failures: string[] = []
    for (const row of [...rows].sort((a, b) => rank(a) - rank(b))) {
      try {
        await store.initProject(await readExisting(await resolve(row), row.id), by)
        const ready = await store.project()
        if (ready) return ready
      } catch (err) {
        if (err instanceof AccountStoreError) throw err
        failures.push(`"${row.label}": ${explain(err)}`)
      }
    }
    throw new ControlError(`No se pudo inicializar la configuración de extracción. ${failures.join(' ')}`)
  }

  async function readExisting(account: ApifyAccount, sourceAccountId: string) {
    if (!account.ready) throw new ControlError(account.problems.join(', '))
    const api = call(account.token)
    const task = await findTask(api, account.taskId)
    if (!task?.actId) throw new ControlError('no se pudo leer su Task')
    const [raw, schedules, schema] = await Promise.all([
      api<Record<string, unknown>>(`/actor-tasks/${encodeURIComponent(task.id)}/input`),
      controlFor(account.token, task.id).listTaskSchedules(),
      loadActorSchema(api, task.actId),
    ])
    // Solo para la copia de respaldo y la ventana inicial: decidir cuándo es del planificador.
    const schedule = schedules[0] ?? null
    const { startUrls, ...rest } = pickSchemaFields(schema, raw)
    const groups = (Array.isArray(startUrls) ? startUrls : []).map((u) => parseGroupUrl(typeof u === 'string' ? u : (u as { url?: unknown })?.url))
    if (groups.length === 0 || groups.some((g) => g === null)) throw new ControlError('su Task no tiene grupos de Facebook reconocibles')
    const unique = [...new Map(groups.map((g) => [g!.key, g!])).values()]
    const limit = Number(rest.resultsLimit)
    const hours: unknown = (intervalMinutesFromCron(schedule?.cron) ?? 0) / 60
    const input = {
      ...rest,
      // Sin máximo por grupo, una corrida no tendría límite de costo.
      resultsLimit: isResultsLimit(limit) ? limit : DEFAULT_RESULTS_LIMIT,
      onlyPostsNewerThan:
        typeof rest.onlyPostsNewerThan === 'string' && rest.onlyPostsNewerThan
          ? rest.onlyPostsNewerThan
          : `${isIntervalHours(hours) ? windowMinutesForInterval(hours) : 1500} minutes`,
    }
    const errors = inputErrors(schema, { ...input, startUrls: unique.map((g) => ({ url: g.url })) })
    if (errors.length > 0) throw new ControlError(`su configuración no cumple el esquema del Actor: ${errors.join(', ')}`)
    const { build, timeoutSecs, memoryMbytes } = (task.options ?? {}) as Record<string, unknown>
    return {
      sourceAccountId,
      groups: unique,
      initialState: await backupOf(api, task.id, schedule?.id ?? null, schema, raw),
      config: {
        actor_id: task.actId,
        input,
        task_options: Object.fromEntries(Object.entries({ build, timeoutSecs, memoryMbytes }).filter(([, v]) => v !== undefined && v !== null)),
        cron: schedule?.cron || '0 0 * * *',
        // La hora del plan es la local del proyecto, no la del antiguo horario.
        timezone: 'America/Tijuana',
        default_budget_usd: await proposedBudget(await store.list()),
      },
    }
  }

  /**
   * Copia completa de la Task, su horario y sus webhooks. Sin secretos: de los
   * campos ajenos al esquema y de las cabeceras del webhook solo se anota que existían.
   */
  async function backupOf(api: ReturnType<typeof call>, taskId: string, scheduleId: string | null, schema: InputSchema, raw: Record<string, unknown>) {
    const [task, schedule, hooks] = await Promise.all([
      api<{ data?: Record<string, unknown> }>(`/actor-tasks/${encodeURIComponent(taskId)}`),
      scheduleId ? api<{ data?: Record<string, unknown> }>(`/schedules/${encodeURIComponent(scheduleId)}`) : null,
      api<{ data?: { items?: Array<Record<string, unknown>> } }>('/webhooks?limit=1000&desc=true'),
    ])
    const input = pickSchemaFields(schema, raw)
    const { input: _embedded, ...taskFields } = task.data ?? {}
    return {
      taken_at: new Date().toISOString(),
      task: taskFields,
      input,
      omitted_input_fields: Object.keys(raw).filter((k) => !(k in input)),
      schedule: schedule?.data ?? null,
      webhooks: (hooks.data?.items ?? []).map(({ headersTemplate, ...w }) => ({ ...w, had_headers: Boolean(headersTemplate) })),
    }
  }

  async function proposedBudget(rows: AccountRow[]): Promise<number> {
    return defaultBudgetUsd(rows.map((r) => ({ isActive: r.is_active, isOriginal: r.is_original, budgetUsd: accountLimits(r, env).budgetUsd })))
  }

  // ---- Sincronización y diagnóstico --------------------------------------

  /** Apaga el horario de Apify si lo hubiera y lo confirma. True si estaba encendido. */
  async function silence(token: string, taskId: string): Promise<boolean> {
    const control = controlFor(token, taskId)
    if (!(await control.listTaskSchedules()).some((s) => s.enabled)) return false
    await control.setEnabled(false)
    return true
  }

  /** Lleva a Apify los grupos y límites vigentes, y apaga cualquier horario suyo. No enciende nada. */
  async function sync(row: AccountRow, p: Project): Promise<string[]> {
    const account = await resolve(row)
    if (!account.ready) throw new ControlError(`"${row.label}" no está lista: ${account.problems.join(', ')}.`)
    const api = call(account.token)
    const taskId = await realTaskId(account)
    const desired = desiredState(p)
    const done: string[] = []
    // Nunca enciende el plan a cambio: extraer solo empieza con «Conectar y activar».
    if (await silence(account.token, taskId)) done.push('horario de Apify apagado')
    if (desired) {
      await validateInputs(api, p.config.actor_id, runInputs(p))
      await applyDesired(api, taskId, desired, done)
    } // Sin grupos activos no hay nada que llevar: la Task no admite una lista vacía.
    if (p.config.restored_at) await store.setRestored(false)
    await store.update(row.id, { synced_version: (await store.project())?.config.version ?? p.config.version })
    return done
  }

  /** Identidad, consumo y recursos reales de la cuenta. Solo lee Apify. */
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
        await controlFor(account.token, '').monthlyUsage().then((u) => saveUsage(id, u)).catch((err) => problems.push(`Consumo: ${explain(err)}`))
        if (account.taskId) {
          try {
            const p = await project()
            const taskId = await realTaskId(account)
            problems.push(
              ...(await inspect(api, controlFor(account.token, taskId), {
                taskId,
                actorId: p.config.actor_id,
                desired: desiredState(p),
                webhookUrl: row.is_original ? null : webhookUrl(baseUrl, id),
              })),
            )
          } catch (err) {
            problems.push(explain(err))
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
   * Prepara (o repara) una cuenta, también si está vacía: Task y webhook. Cada paso queda anotado y es idempotente: tras una
   * interrupción se vuelve a llamar y continúa sin duplicar. No lanza nada.
   */
  async function prepare(id: string): Promise<{ ok: boolean; problems: string[]; created: string[] }> {
    const { row } = await find(id)
    const created: string[] = []
    const mark = (patch: AccountPatch) => store.update(id, { ...patch, setup_updated_at: new Date().toISOString() })
    await mark({ setup_status: 'running', setup_step: 'configuración', setup_error: null, setup_attempts: (row.setup_attempts ?? 0) + 1 })
    try {
      const p = await project()
      const desired = desiredState(p)
      if (!desired) throw new ControlError('No hay grupos de Facebook activos. Agrega o reactiva uno.')
      if (row.is_original) {
        // Sus recursos y su webhook se crearon a mano: solo se sincroniza.
        created.push(...(await sync(row, p)))
        const account = await resolve(row)
        const api = call(account.token)
        const task = await findTask(api, await realTaskId(account))
        if (task && account.webhookSecret && (await webhookProblem(api, task, null))) {
          await mark({ setup_step: 'webhook' })
          await ensureWebhook(api, task.id, webhookUrl(baseUrl, null), account.webhookSecret, created)
        }
      } else {
        const secrets = await store.secrets(id)
        if (!secrets?.token || !secrets.webhookSecret) throw new ControlError('Las credenciales no están disponibles. Vuelve a pegar el token.')
        const api = call(secrets.token, 40_000)
        await validateInputs(api, p.config.actor_id, runInputs(p))
        await mark({ setup_step: 'Task' })
        const taskId = await ensureTask(api, { taskId: row.task_id, actorId: p.config.actor_id, desired, mayCreate: true }, created)
        if (taskId !== row.task_id) await store.update(id, { task_id: taskId })
        await mark({ setup_step: 'webhook' })
        await ensureWebhook(api, taskId, webhookUrl(baseUrl, id), secrets.webhookSecret, created)
        await mark({ setup_step: 'límites' })
        await applyDesired(api, taskId, desired, created)
        await silence(secrets.token, taskId)
        if (p.config.restored_at) await store.setRestored(false)
        await store.update(id, { synced_version: (await store.project())?.config.version ?? p.config.version })
      }
      await mark({ setup_step: 'verificación' })
      const verified = await check(id)
      if (!verified.ok) throw new ControlError(verified.problems.join(' '))
      await mark({ setup_status: 'ready', setup_step: null, setup_error: null, setup_attempts: 0 })
      return { ok: true, problems: [], created }
    } catch (err) {
      if (err instanceof AccountStoreError) throw err
      const detail = explain(err)
      await mark({ setup_status: 'failed', setup_error: detail.slice(0, 500), last_checked_at: new Date().toISOString(), last_check_ok: false, last_check_detail: detail.slice(0, 500) })
      return { ok: false, problems: [detail], created }
    }
  }

  // ---- Transiciones -------------------------------------------------------

  /**
   * Pausa la cuenta activa, comprueba en Apify que quedó en pausa y cambia. Si no
   * se puede saber cómo quedó (token vencido, Apify caído), no cambia nada.
   */
  async function switchTo(row: AccountRow, rows: AccountRow[], holder: string): Promise<void> {
    const previous = rows.find((r) => r.is_active) ?? null
    if (previous) {
      const from = await resolve(previous)
      try {
        if (!from.token) throw new ControlError('no hay credenciales para consultarla')
        const task = from.taskId ? await findTask(call(from.token), from.taskId) : null
        if (task) {
          await silence(from.token, task.id)
        } else if (from.taskId) await readIdentity(call(from.token)) // Sin Task no puede extraer, pero la cuenta debe responder.
      } catch (err) {
        const hint = badToken(err) ? ` Guarda un token vigente de "${previous.label}" en Administrar cuentas → Editar.` : ' Vuelve a intentarlo.'
        throw new ControlError(`No se cambió de cuenta: no se pudo confirmar que "${previous.label}" quedara en pausa (${explain(err)}).${hint}`, 502)
      }
    }
    await store.activate(row.id, previous?.id ?? null, { name: OPS_LOCK, holder })
  }

  /** Cuenta lista y sincronizada, reparando lo que falte. */
  async function makeReady(id: string): Promise<string[]> {
    const { row } = await find(id)
    const p = await project()
    if (activeGroups(p).length === 0) throw new ControlError('No hay grupos de Facebook activos. Agrega o reactiva uno.')
    const state = row.setup_status === 'ready' && row.synced_version === p.config.version ? await check(id) : null
    if (state?.ok) return []
    const fixed = await prepare(id)
    if (!fixed.ok) throw new ControlError(`No se activó la cuenta. ${fixed.problems.join(' ')}`)
    return fixed.created
  }

  async function activateAndResume(id: string, holder: string): Promise<{ ok: boolean; message: string }> {
    const created = await makeReady(id)
    const { row, rows } = await find(id)
    const account = await resolve(row)
    const taskId = await realTaskId(account)
    const p = await project()
    // Que quepa al menos una muestra; el tamaño de cada día lo fija el planificador.
    const usage = await reconcile(ledger, account, taskId, { fetchImpl }).catch(() => null)
    assertBudget({ limits: account.limits, usage, volume: { groups: 1, runs: 1, maxPosts: CHUNK }, usdPerPost: await usdPerPost(), committedUsd: await committedUsd(row.id) })
    await silence(account.token, taskId)
    if (!row.is_active) await switchTo(row, rows, holder)
    try {
      await store.updateConfig({ planner_enabled: true, app_url: baseUrl.replace(/\/+$/, '') }, 'activación')
    } catch {
      return { ok: false, message: `"${row.label}" es la cuenta activa, pero no se pudo encender el plan diario. Vuelve a intentarlo.` }
    }
    const added = created.length > 0 ? ` Se preparó: ${created.join(', ')}.` : ''
    return { ok: true, message: `Extracción activa con "${row.label}". El plan de cada día sale después de las ${p.config.run_hour}:00.${added}` }
  }

  // ---- Cambios de configuración y grupos ----------------------------------

  /**
   * Único camino para cambiar grupos o límites: guarda en Supabase y sincroniza la
   * cuenta activa. Si Apify no responde, el cambio queda guardado y se lleva
   * después. No cambia el gasto: el planificador reparte un presupuesto fijo.
   */
  async function change(save: () => Promise<void>, done: string): Promise<{ ok: boolean; message: string }> {
    await save()
    const active = (await store.list()).find((r) => r.is_active)
    if (!active) return { ok: true, message: done }
    try {
      const saved = await project()
      await sync(active, saved)
      return { ok: true, message: `${done}${activeGroups(saved).length === 0 ? ' No quedan grupos activos: no se extrae nada.' : ''}` }
    } catch (err) {
      if (err instanceof AccountStoreError) throw err
      return { ok: false, message: `${done} Aún no se pudo llevar a Apify (${explain(err)}); se reintentará solo.` }
    }
  }

  async function knownGroup(key: unknown): Promise<FbGroup> {
    const g = (await project()).groups.find((x) => x.group_key === key)
    if (!g) throw new ControlError('El grupo ya no existe.', 404)
    return g
  }

  return {
    check,
    prepare: (id: string) => locked(() => prepare(id)),
    project,

    /**
     * Alta con solo el token: obtiene la identidad, cifra el token y prepara
     * Apify. Repetirla con la misma cuenta la retoma, no la duplica.
     */
    connect: (input: Record<string, unknown>, email: string) =>
      locked(async (): Promise<{ id: string; label: string; problems: string[]; created: string[] }> => {
        const token = parseToken(input.token)
        const chosen = input.budgetUsd === undefined ? undefined : parseBudget(input.budgetUsd)
        if (input.authorized !== true) throw new ControlError('Confirma que Apify autorizó esta cuenta adicional.', 400)
        const identity = await readIdentity(call(token)).catch((err) => {
          throw new ControlError(explain(err), 400)
        })
        const rows = await store.list()
        for (const r of rows.filter((x) => !x.apify_user_id)) {
          // La original aún no se ha identificado: se compara en vivo.
          const known = await resolve(r)
          const own = known.token ? await readIdentity(call(known.token)).catch(() => null) : null
          if (own) r.apify_user_id = own.id
        }
        const existing = rows.find((r) => r.apify_user_id === identity.id)
        if (existing?.is_original) throw new ControlError(`Esa cuenta de Apify ya está registrada como "${existing.label}". Elígela en el selector.`)
        let id: string
        let label: string
        if (existing) {
          id = existing.id
          label = existing.label
          await store.setToken(id, { token, webhookSecret: null, taskId: null, userId: identity.id, username: identity.username })
        } else {
          label = uniqueLabel(identity.username, rows)
          const usage = await controlFor(token, '').monthlyUsage().catch(() => null)
          const base = (await store.project())?.config.default_budget_usd ?? (await proposedBudget(rows))
          id = await store.create({
            label,
            token,
            webhookSecret: newSecret(),
            taskId: null,
            userId: identity.id,
            username: identity.username,
            // Sin pasar del máximo que permite el plan de esa cuenta.
            budgetUsd: chosen === undefined ? (usage?.limitUsd ? Math.min(base, usage.limitUsd) : base) : chosen,
            autoPause: input.autoPause !== false,
            authorizedBy: email,
            authorizationRef: '',
          })
        }
        const { problems, created } = await prepare(id)
        return { id, label, problems, created }
      }),

    update: (id: string, input: Record<string, unknown>): Promise<void> =>
      locked(async () => {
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
      }),

    /** Cambia la cuenta activa sin encender la nueva. */
    activate: (id: string) =>
      locked(async (holder): Promise<{ message: string }> => {
        const { row } = await find(id)
        if (row.is_active) return { message: `"${row.label}" ya es la cuenta activa.` }
        await makeReady(id)
        const fresh = await find(id)
        await switchTo(fresh.row, fresh.rows, holder)
        return { message: `Cuenta activa: "${row.label}". Su extracción sigue como estaba: revísala antes de continuar.` }
      }),

    /**
     * "Conectar y activar": comprueba y repara la cuenta, revisa el presupuesto,
     * pausa y verifica la anterior, cambia, enciende y vuelve a verificar. Si algo
     * falla antes del cambio, todo sigue como estaba.
     */
    activateAndResume: (id: string) => locked((holder) => activateAndResume(id, holder)),

    /** Pausa la extracción de cualquier cuenta (p. ej. una inactiva que quedó encendida). */
    pause: (id: string) =>
      locked(async (): Promise<{ message: string }> => {
        const { row } = await find(id)
        const account = await resolve(row)
        if (!account.ready) throw new ControlError(`"${row.label}" no está lista: ${account.problems.join(', ')}`)
        const changed = await silence(account.token, await realTaskId(account))
        return { message: changed ? `Extracción de "${row.label}" en pausa.` : `"${row.label}" ya estaba en pausa.` }
      }),

    /** Solo la cuenta activa debe tener extracciones programadas. True si la pausó. */
    pauseIfInactive: (id: string) =>
      locked(async (): Promise<boolean> => {
        const { row } = await find(id)
        if (row.is_active) return false
        const account = await resolve(row)
        return silence(account.token, await realTaskId(account))
      }),

    remove: (id: string) =>
      locked(async (): Promise<{ message: string }> => {
        const { row } = await find(id)
        if (row.is_original) throw new ControlError('La cuenta original no se puede eliminar.')
        if (row.is_active) throw new ControlError('Activa otra cuenta antes de eliminar esta.')
        const account = await resolve(row)
        let note = ' En Apify conserva su Task.'
        if (account.token && account.taskId) {
          try {
            await silence(account.token, account.taskId)
          } catch (err) {
            if (!badToken(err)) throw new ControlError(`No se eliminó: no se pudo pausar su extracción en Apify (${explain(err)}).`, 502)
            note = ' No se pudo pausar en Apify porque el token ya no sirve: apaga su Schedule allí.'
          }
        }
        await store.remove(id)
        return { message: `Cuenta "${row.label}" eliminada. Su historial se conserva.${note}` }
      }),

    /**
     * Mantenimiento automático al abrir el panel: inicializa la configuración,
     * retoma preparaciones interrumpidas, lleva cambios pendientes a la cuenta
     * activa y repara recursos faltantes. Nunca enciende ni cambia de cuenta.
     */
    maintain: (now = Date.now()) =>
      locked(async (): Promise<{ message: string | null }> => {
        const p = await project()
        const notes: string[] = []
        // Tras restaurar la copia original, nada se sincroniza hasta que lo pida el operador.
        if (p.config.restored_at) return { message: null }
        for (const row of await store.list()) {
          const broken = row.setup_status !== 'ready'
          if (broken && (row.setup_attempts ?? 0) >= MAX_AUTO_ATTEMPTS) continue
          const unsynced = row.is_active && row.synced_version !== p.config.version
          const stale = row.is_active && now - Date.parse(row.last_checked_at ?? '1970-01-01') > 24 * HOUR
          if (!broken && !unsynced && !stale) continue
          if (!broken && unsynced && activeGroups(p).length === 0) {
            await sync(row, p).catch(() => undefined)
            continue
          }
          if (!broken && !unsynced && (await check(row.id)).ok) continue
          const r = await prepare(row.id)
          if (!r.ok) notes.push(`"${row.label}": ${r.problems.join(' ')}`)
          else if (r.created.length > 0) notes.push(`"${row.label}": se actualizó ${r.created.join(', ')}.`)
        }
        return { message: notes.join(' ') || null }
      }),

    /**
     * Verificación en seco: compara el proyecto con lo que hay de verdad en Apify y
     * valida la configuración. No escribe en Apify ni en la base, ni lanza nada.
     */
    async verify(): Promise<VerifyLine[]> {
      const lines: VerifyLine[] = []
      const step = async (label: string, work: () => Promise<string>) => {
        try {
          lines.push({ label, ok: true, detail: await work() })
        } catch (err) {
          lines.push({ label, ok: false, detail: explain(err) })
        }
      }
      const row = (await store.list()).find((r) => r.is_active)
      if (!row) return [{ label: 'Cuenta activa', ok: false, detail: 'no hay ninguna' }]
      const account = await resolve(row)
      if (!account.ready) return [{ label: `Cuenta "${row.label}"`, ok: false, detail: account.problems.join(', ') }]
      const api = call(account.token)
      await step(`Cuenta "${row.label}"`, async () => `token válido, usuario ${(await readIdentity(api)).username}`)
      let p = await store.project()
      await step('Configuración del proyecto', async () => {
        if (p) return `versión ${p.config.version} en Supabase, ${activeGroups(p).length} grupos activos`
        const found = await readExisting(account, row.id)
        p = { config: { ...found.config, version: 0, restored_at: null, planner_enabled: false, run_hour: 7, exploration_share: 0.15, recovery_share: 0.1, overhead_usd_per_post: 0 }, groups: found.groups.map((g) => ({ group_key: g.key, url: g.url, name: null, status: 'active', results_limit: null, priority: 2 })) }
        return `aún sin guardar; se tomará de la Task: ${found.groups.length} grupos, máximo ${found.config.input.resultsLimit}, ventana ${found.config.input.onlyPostsNewerThan}`
      })
      if (!p) return lines
      const plan = p
      await step('Actor y esquema oficial', async () => {
        await validateInputs(api, plan.config.actor_id, runInputs(plan))
        return 'disponible, con permisos limitados, y acepta la configuración'
      })
      const taskId = await realTaskId(account).catch(() => account.taskId)
      const control = controlFor(account.token, taskId)
      await step('Task, webhook y horario', async () => {
        const problems = await inspect(api, control, { taskId, actorId: plan.config.actor_id, desired: desiredState(plan), webhookUrl: row.is_original ? null : webhookUrl(baseUrl, row.id) })
        if (problems.length > 0) throw new ControlError(problems.join(' '))
        return 'coinciden con Renta Segura'
      })
      await step('Horario de Apify', async () => ((await control.listTaskSchedules()).some((s) => s.enabled) ? 'encendido; se apagará al sincronizar' : 'apagado'))
      await step('Presupuesto', async () => {
        const budget = evaluateBudget(account.limits, await control.monthlyUsage())
        const committed = await committedUsd(row.id)
        return `consumo $${budget.usage?.usedUsd.toFixed(2)}, quedan $${(remainingUsd(budget) ?? 0).toFixed(2)}${committed > 0 ? ` menos $${committed.toFixed(2)} reservados` : ''}`
      })
      return lines
    },

    /**
     * Devuelve la Task y el horario de donde salió la configuración a como estaban
     * al inicializar, EN PAUSA, y deja de sincronizar hasta que el operador active
     * o cambie algo.
     */
    restoreBackup: () =>
      locked(async (): Promise<{ message: string }> => {
        const backup = await store.backup()
        if (!backup?.sourceAccountId) throw new ControlError('No hay una copia que restaurar.')
        const { row } = await find(backup.sourceAccountId)
        const account = await resolve(row)
        if (!account.ready) throw new ControlError(`"${row.label}" no está lista: ${account.problems.join(', ')}`)
        const api = call(account.token)
        const { task, input, schedule } = backup.state as { task: { id: string; options?: Record<string, unknown> }; input: Record<string, unknown>; schedule: (Record<string, unknown> & { id: string }) | null }
        await store.updateConfig({ planner_enabled: false }, 'restauración')
        await silence(account.token, task.id)
        const path = `/actor-tasks/${encodeURIComponent(task.id)}`
        await api(`${path}/input`, 'PUT', input)
        await api(path, 'PUT', { options: { maxTotalChargeUsd: null, ...(task.options ?? {}) } })
        if (schedule) await api(`/schedules/${encodeURIComponent(schedule.id)}`, 'PUT', { cronExpression: schedule.cronExpression, timezone: schedule.timezone, actions: schedule.actions, isEnabled: false })
        await store.setRestored(true)
        return { message: `Configuración original de "${row.label}" restaurada en Apify, en pausa. Los grupos de Renta Segura no cambian.` }
      }),

    // ---- Configuración general y grupos ------------------------------------

    async pauseActive(): Promise<{ message: string }> {
      // Sin esperar turno: desde aquí la base rechaza cualquier lanzamiento del plan,
      // aunque haya otra operación en curso o Apify no responda.
      await store.updateConfig({ planner_enabled: false }, 'pausa')
      return locked(async () => {
        const row = (await store.list()).find((r) => r.is_active)
        const account = row && (await resolve(row))
        if (account?.ready) await silence(account.token, await realTaskId(account))
        return { message: 'Extracción en pausa.' }
      })
    },

    setRunHour: (hour: unknown, by: string) =>
      locked(async () => {
        if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 23) throw new ControlError('Hora no válida', 400)
        await project()
        await store.updateConfig({ run_hour: hour }, by)
        return { ok: true, message: `El plan del día sale después de las ${hour}:00.` }
      }),

    setDefaultLimit: (limit: unknown, by: string) =>
      locked(async () => {
        if (!isResultsLimit(limit)) throw new ControlError('Cantidad no válida', 400)
        const p = await project()
        return change(() => store.updateConfig({ input: { ...p.config.input, resultsLimit: limit } }, by), `Extracción manual: hasta ${limit} publicaciones por grupo.`)
      }),

    addGroup: (input: Record<string, unknown>, by: string) =>
      locked(async () => {
        const link = parseGroupUrl(input.url)
        if (!link) throw new ControlError('Pega el enlace completo del grupo, como https://www.facebook.com/groups/nombre. Si es un enlace corto para compartir, ábrelo y copia la dirección del navegador.', 400)
        const resultsLimit = parseGroupLimit(input.limit)
        const name = parseGroupName(input.name)
        const known = (await project()).groups.find((g) => g.group_key === link.key)
        if (known) throw new ControlError(known.status === 'paused' ? 'Ese grupo ya está en la lista, en pausa. Reactívalo.' : 'Ese grupo ya está en la lista.')
        return change(() => store.putGroup({ key: link.key, url: link.url, name, resultsLimit }, by), 'Grupo agregado. Se probará con una muestra pequeña y, según lo que aporte, recibirá más o menos.')
      }),

    updateGroup: (key: unknown, input: Record<string, unknown>) =>
      locked(async () => {
        const g = await knownGroup(key)
        const patch = {
          ...(input.name === undefined ? {} : { name: parseGroupName(input.name) }),
          ...(input.limit === undefined ? {} : { results_limit: parseGroupLimit(input.limit) }),
          ...(input.priority === undefined ? {} : { priority: parsePriority(input.priority) }),
        }
        return change(() => store.updateGroup(g.group_key, patch), 'Grupo actualizado.')
      }),

    setGroupStatus: (key: unknown, status: 'active' | 'paused') =>
      locked(async () => {
        const g = await knownGroup(key)
        return change(() => store.updateGroup(g.group_key, { status }), status === 'active' ? 'Grupo reactivado.' : 'Grupo en pausa.')
      }),

    removeGroup: (key: unknown) =>
      locked(async () => {
        const g = await knownGroup(key)
        return change(() => store.updateGroup(g.group_key, { deleted_at: new Date().toISOString() }), 'Grupo eliminado. Sus publicaciones e historial se conservan.')
      }),

    async listGroups(): Promise<{ groups: GroupView[]; defaultLimit: number; runHour: number }> {
      const [p, history, performance, price] = await Promise.all([project(), store.groupHistory(), store.performance(30), usdPerPost()])
      return {
        defaultLimit: p.config.input.resultsLimit,
        runHour: p.config.run_hour,
        groups: p.groups.map((g) => {
          const perf = performance.find((x) => x.group_key === g.group_key) ?? null
          // Lo facturado si se conoce; si no, lo extraído por el precio medido.
          const cost = perf && Math.max(perf.cost_usd ?? 0, perf.extracted * (price + p.config.overhead_usd_per_post))
          return { ...g, performance: perf, usdPerUseful: perf && cost && perf.useful > 0 ? cost / perf.useful : null, history: history.find((h) => h.group_key === g.group_key) ?? null }
        }),
      }
    },

    /** Antes de pagar una extracción: que el resultado tenga a dónde llegar. */
    async assertDeliverable(row: { id: string | null }): Promise<void> {
      if (!row.id) return
      const { row: found } = await find(row.id)
      const account = await resolve(found)
      const task = await findTask(call(account.token), account.taskId)
      if (!task) throw new ControlError('La Task de la cuenta ya no existe en Apify.')
      const problem = await webhookProblem(call(account.token), task, found.is_original ? null : webhookUrl(baseUrl, found.id))
      if (problem) throw new ControlError(`No se lanzó la extracción: ${problem}`)
    },

    /** Todas las cuentas con su consumo al momento. Nunca incluye credenciales. */
    async list(): Promise<AccountView[]> {
      const rows = await store.list()
      const config = (await store.project().catch(() => null))?.config
      const version = config?.version ?? null
      const restored = Boolean(config?.restored_at)
      return Promise.all(
        rows.map(async (row): Promise<AccountView> => {
          const account = await resolve(row).catch(() => null)
          let live: MonthlyUsage | null = null
          let liveError: string | null = null
          let scheduleEnabled: boolean | null = null
          if (account?.token) {
            const control = controlFor(account.token, account.taskId, 7_000)
            const [usage, schedules] = await Promise.all([
              (row.is_active ? realTaskId(account).then((t) => reconcile(ledger, account, t, { fetchImpl })) : control.monthlyUsage()).catch((err) => {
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
          const reserved = await committedUsd(row.id).catch(() => 0)
          const left = remainingUsd(budget)
          const problem = row.setup_status !== 'ready' && row.setup_error ? row.setup_error : account && account.problems.length > 0 ? account.problems.join(', ') : liveError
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
              remainingUsd: left === null ? null : Math.max(0, left - reserved),
              reservedUsd: reserved,
              cycleEnd: usage.cycleEnd,
              stale: !live,
              checkedAt: live ? new Date().toISOString() : row.last_checked_at,
            },
            connection: problem
              ? { ok: false, detail: problem, checkedAt: new Date().toISOString() }
              : { ok: row.last_check_ok ?? (live ? true : null), detail: row.last_check_detail, checkedAt: row.last_checked_at },
            // Con la cuenta activa manda el planificador; en las demás no debería haber nada encendido.
            scheduleEnabled: row.is_active ? Boolean(config?.planner_enabled) || scheduleEnabled === true : scheduleEnabled,
            blocked: launchBlockReason(limits, evaluateBudget(limits, live)),
            needsAttention:
              (row.setup_status !== 'ready' && (row.setup_attempts ?? 0) < MAX_AUTO_ATTEMPTS) ||
              (row.is_active && !restored && (version === null || row.synced_version !== version || Date.now() - Date.parse(row.last_checked_at ?? '1970-01-01') > 24 * HOUR)),
          }
        }),
      )
    },
  }
}

function uniqueLabel(username: string, rows: AccountRow[]): string {
  const base = username.slice(0, 50)
  const taken = new Set(rows.map((r) => r.label.trim().toLowerCase()))
  for (let n = 1; ; n++) {
    const label = n === 1 ? base : `${base} (${n})`
    if (!taken.has(label.toLowerCase())) return label
  }
}
