// Cuentas de Apify (solo servidor): datos en apify_accounts, credenciales
// cifradas en Supabase Vault. Sin dependencias en ejecución, para probarlo con
// `node --test`.
//
// La cuenta "original" usa las variables de Vercel mientras no se le guarde un
// token en el panel. Hay una sola cuenta activa y el cambio es siempre manual:
// a propósito NO existe cambio automático, ni por error ni por crédito agotado.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Limits } from './control'
import type { LockStore } from './ops-lock'
import type { GroupPerformance } from './planner'
import type { ExtractionConfig, FbGroup, Project } from './project'

export type Env = Record<string, string | undefined>

export interface AccountRow {
  id: string
  label: string
  is_original: boolean
  is_active: boolean
  token_secret_id: string | null
  task_id: string | null
  apify_user_id: string | null
  apify_username: string | null
  authorization_confirmed_at: string | null
  authorization_confirmed_by: string | null
  authorization_ref: string | null
  limits_managed: boolean
  monthly_budget_usd: number | string | null
  auto_pause: boolean
  last_checked_at: string | null
  last_check_ok: boolean | null
  last_check_detail: string | null
  usage_usd: number | string | null
  usage_limit_usd: number | string | null
  cycle_start: string | null
  cycle_end: string | null
  /** Avance de la preparación en Apify; se retoma si quedó a medias. */
  setup_status: 'pending' | 'running' | 'failed' | 'ready'
  setup_step: string | null
  setup_error: string | null
  setup_attempts: number
  setup_updated_at: string | null
  /** Versión de la configuración del proyecto que ya tiene su Task. */
  synced_version: number | null
}

const COLUMNS =
  'id, label, is_original, is_active, token_secret_id, task_id, apify_user_id, apify_username, authorization_confirmed_at, authorization_confirmed_by, authorization_ref, limits_managed, monthly_budget_usd, auto_pause, last_checked_at, last_check_ok, last_check_detail, usage_usd, usage_limit_usd, cycle_start, cycle_end, setup_status, setup_step, setup_error, setup_attempts, setup_updated_at, synced_version'

export interface Secrets {
  token: string
  webhookSecret: string
}

/** Cuenta lista para operar. `id` es null solo si aún no se aplicó la migración. */
export interface ApifyAccount extends Secrets {
  id: string | null
  label: string
  isOriginal: boolean
  isActive: boolean
  taskId: string
  limits: Limits
  /** Motivos por los que no se puede usar (nunca valores). */
  problems: string[]
  ready: boolean
}

export function limitsFromEnv(env: Env): Limits {
  const raw = env.APIFY_MONTHLY_BUDGET_USD?.trim() ?? ''
  const n = Number(raw)
  const valid = raw !== '' && Number.isFinite(n) && n >= 0
  return {
    budgetUsd: valid ? n : null,
    invalid: raw !== '' && !valid,
    autoPause: env.APIFY_BUDGET_AUTOPAUSE === '1',
    launchesDisabled: env.APIFY_LAUNCHES_DISABLED === '1',
  }
}

export function accountLimits(row: AccountRow, env: Env): Limits {
  const fromEnv = limitsFromEnv(env)
  if (!row.limits_managed) return fromEnv
  return {
    budgetUsd: row.monthly_budget_usd === null ? null : Number(row.monthly_budget_usd),
    invalid: false,
    autoPause: row.auto_pause,
    launchesDisabled: fromEnv.launchesDisabled,
  }
}

function envCredentials(env: Env) {
  const val = (name: string) => env[name]?.trim() ?? ''
  const token = val('APIFY_TOKEN')
  const taskId = val('APIFY_TASK_ID')
  const webhookSecret = val('APIFY_WEBHOOK_SECRET')
  const problems = [
    ...(token ? [] : ['APIFY_TOKEN']),
    ...(taskId ? [] : ['APIFY_TASK_ID']),
    ...(webhookSecret ? [] : ['APIFY_WEBHOOK_SECRET']),
  ]
  return { token, taskId, webhookSecret, problems }
}

export function resolveAccount(row: AccountRow | null, secrets: Secrets | null, env: Env): ApifyAccount {
  if (!row) {
    const c = envCredentials(env)
    return { id: null, label: 'Cuenta principal', isOriginal: true, isActive: true, limits: limitsFromEnv(env), ...c, ready: c.problems.length === 0 }
  }
  const base = { id: row.id, label: row.label, isOriginal: row.is_original, isActive: row.is_active, limits: accountLimits(row, env) }
  if (row.is_original && !row.token_secret_id) {
    const c = envCredentials(env)
    return { ...base, ...c, ready: c.problems.length === 0 }
  }
  // Nunca se recurre a las credenciales de otra cuenta.
  const problems = [
    ...(secrets?.token && secrets.webhookSecret ? [] : ['credenciales no disponibles: vuelve a guardar el token']),
    ...(row.task_id ? [] : ['su preparación en Apify no ha terminado']),
  ]
  return {
    ...base,
    token: secrets?.token ?? '',
    webhookSecret: secrets?.webhookSecret ?? '',
    taskId: row.task_id ?? '',
    problems,
    ready: problems.length === 0,
  }
}

export interface NewAccount extends Secrets {
  label: string
  taskId: string | null
  userId: string
  username: string
  budgetUsd: number | null
  autoPause: boolean
  authorizedBy: string
  authorizationRef: string
}

export type AccountPatch = Partial<
  Pick<
    AccountRow,
    | 'label' | 'task_id' | 'apify_user_id' | 'apify_username' | 'limits_managed' | 'monthly_budget_usd' | 'auto_pause'
    | 'setup_status' | 'setup_step' | 'setup_error' | 'setup_attempts' | 'setup_updated_at' | 'synced_version'
    | 'last_checked_at' | 'last_check_ok' | 'last_check_detail' | 'usage_usd' | 'usage_limit_usd' | 'cycle_start' | 'cycle_end'
  >
>

export interface HistoryRow {
  account_id: string
  month: string
  runs: number
  failed: number
  posts: number
  saved: number
  cost_usd: number | string
  runs_without_cost: number
}

export interface NewProject {
  config: Pick<ExtractionConfig, 'actor_id' | 'input' | 'task_options' | 'cron' | 'timezone' | 'default_budget_usd'>
  groups: Array<{ key: string; url: string }>
  sourceAccountId: string | null
  /** Lo que tenía la Task, para poder volver. */
  initialState: Record<string, unknown>
}

export type GroupPatch = Partial<Pick<FbGroup, 'name' | 'status' | 'results_limit' | 'priority'>> & { deleted_at?: string | null }

export interface GroupHistory {
  group_key: string
  posts_total: number
  saved_total: number
  runs_30d: number
  extracted_30d: number
  new_30d: number
  cost_30d: number | string | null
  recent: Array<{ at: string; status: string; kind: string; account_id: string | null; extracted: number; new: number; truncated: boolean; cost: number | null }>
}

export interface AccountStore extends LockStore {
  /** Null si todavía no se ha inicializado. */
  project(): Promise<Project | null>
  initProject(p: NewProject, by: string): Promise<void>
  updateConfig(patch: Partial<Pick<ExtractionConfig, 'input' | 'planner_enabled' | 'run_hour'>> & { app_url?: string }, by: string): Promise<void>
  backup(): Promise<{ sourceAccountId: string | null; state: Record<string, unknown> } | null>
  setRestored(restored: boolean): Promise<void>
  /** Agrega un grupo o recupera uno eliminado. */
  putGroup(g: { key: string; url: string; name: string | null; resultsLimit: number | null }, by: string): Promise<void>
  updateGroup(key: string, patch: GroupPatch): Promise<void>
  groupHistory(): Promise<GroupHistory[]>
  performance(days: number): Promise<GroupPerformance[]>
  list(): Promise<AccountRow[]>
  secrets(id: string): Promise<Secrets | null>
  create(account: NewAccount): Promise<string>
  setToken(id: string, v: { token: string; webhookSecret: string | null; taskId: string | null; userId: string; username: string }): Promise<void>
  update(id: string, patch: AccountPatch): Promise<void>
  /** Exige el bloqueo vigente y que la activa siga siendo `from`. */
  activate(id: string, from: string | null, lock: { name: string; holder: string }): Promise<void>
  remove(id: string): Promise<void>
  history(): Promise<HistoryRow[]>
}

export class AccountStoreError extends Error {
  readonly code: string | undefined
  constructor(context: string, error: { message?: string; code?: string } | null) {
    super(`${context}: ${error?.message ?? 'error desconocido'}`)
    this.name = 'AccountStoreError'
    this.code = error?.code
  }
}

/** La migración de cuentas aún no está aplicada (Postgres o PostgREST lo dicen distinto). */
export function isMissingAccounts(err: unknown): boolean {
  return err instanceof AccountStoreError && ['42P01', '42703', 'PGRST202', 'PGRST205'].includes(err.code ?? '')
}

export function createAccountStore(admin: SupabaseClient): AccountStore {
  const rpc = async (name: string, args: Record<string, unknown> = {}) => {
    const { data, error } = await admin.rpc(name, args)
    if (error) throw new AccountStoreError(name, error)
    return data
  }
  return {
    async list() {
      const { data, error } = await admin.from('apify_accounts').select(COLUMNS).is('deleted_at', null).order('created_at')
      if (error) throw new AccountStoreError('apify_accounts', error)
      return (data ?? []) as unknown as AccountRow[]
    },
    async secrets(id) {
      const row = ((await rpc('get_apify_account_secrets', { p_id: id })) as Array<{ token: string; webhook_secret: string }> | null)?.[0]
      return row ? { token: row.token, webhookSecret: row.webhook_secret } : null
    },
    async create(a) {
      return (await rpc('create_apify_account', {
        p_label: a.label,
        p_token: a.token,
        p_webhook_secret: a.webhookSecret,
        p_task_id: a.taskId,
        p_user_id: a.userId,
        p_username: a.username,
        p_budget_usd: a.budgetUsd,
        p_auto_pause: a.autoPause,
        p_authorized_by: a.authorizedBy,
        p_authorization_ref: a.authorizationRef,
      })) as string
    },
    async setToken(id, v) {
      await rpc('set_apify_account_token', {
        p_id: id,
        p_token: v.token,
        p_webhook_secret: v.webhookSecret,
        p_task_id: v.taskId,
        p_user_id: v.userId,
        p_username: v.username,
      })
    },
    async update(id, patch) {
      const { error } = await admin.from('apify_accounts').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id)
      if (error) throw new AccountStoreError('apify_accounts', error)
    },
    async activate(id, from, lock) {
      await rpc('switch_apify_account', { p_id: id, p_from: from, p_lock: lock.name, p_holder: lock.holder })
    },
    async acquireLock(name, holder, ttlSeconds) {
      return (await rpc('acquire_apify_sync_lock', { p_name: name, p_holder: holder, p_ttl_seconds: ttlSeconds })) === true
    },
    async releaseLock(name, holder) {
      await rpc('release_apify_sync_lock', { p_name: name, p_holder: holder })
    },
    async project() {
      const [config, groups] = await Promise.all([
        admin.from('apify_extraction_config').select('actor_id, input, task_options, cron, timezone, default_budget_usd, version, restored_at, planner_enabled, run_hour, exploration_share, recovery_share, overhead_usd_per_post').maybeSingle(),
        admin.from('fb_groups').select('group_key, url, name, status, results_limit, priority').is('deleted_at', null).order('created_at').order('group_key'),
      ])
      if (config.error) throw new AccountStoreError('apify_extraction_config', config.error)
      if (groups.error) throw new AccountStoreError('fb_groups', groups.error)
      if (!config.data) return null
      const c = config.data as unknown as ExtractionConfig
      return { config: { ...c, default_budget_usd: Number(c.default_budget_usd), exploration_share: Number(c.exploration_share), recovery_share: Number(c.recovery_share), overhead_usd_per_post: Number(c.overhead_usd_per_post) }, groups: (groups.data ?? []) as unknown as FbGroup[] }
    },
    async initProject(p, by) {
      await rpc('init_apify_extraction', {
        p_config: { ...p.config, source_account_id: p.sourceAccountId, initial_state: p.initialState, updated_by: by },
        p_groups: p.groups.map((g) => ({ group_key: g.key, url: g.url, created_by: by })),
      })
    },
    async updateConfig(patch, by) {
      const { error } = await admin.from('apify_extraction_config').update({ ...patch, updated_by: by }).eq('id', true)
      if (error) throw new AccountStoreError('apify_extraction_config', error)
    },
    async backup() {
      const { data, error } = await admin.from('apify_extraction_config').select('source_account_id, initial_state').maybeSingle()
      if (error) throw new AccountStoreError('apify_extraction_config', error)
      return data?.initial_state ? { sourceAccountId: data.source_account_id as string | null, state: data.initial_state as Record<string, unknown> } : null
    },
    async setRestored(restored) {
      const { error } = await admin.from('apify_extraction_config').update({ restored_at: restored ? new Date().toISOString() : null }).eq('id', true)
      if (error) throw new AccountStoreError('apify_extraction_config', error)
    },
    async putGroup(g, by) {
      const { error } = await admin
        .from('fb_groups')
        .upsert({ group_key: g.key, url: g.url, name: g.name, results_limit: g.resultsLimit, status: 'active', deleted_at: null, created_by: by })
      if (error) throw new AccountStoreError('fb_groups', error)
    },
    async updateGroup(key, patch) {
      const { error } = await admin.from('fb_groups').update(patch).eq('group_key', key)
      if (error) throw new AccountStoreError('fb_groups', error)
    },
    async groupHistory() {
      return ((await rpc('fb_group_history')) ?? []) as GroupHistory[]
    },
    async performance(days) {
      const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))
      const rows = ((await rpc('fb_group_performance', { p_days: days })) ?? []) as GroupPerformance[]
      return rows.map((r) => ({ ...r, freshness_hours: n(r.freshness_hours), posts_per_day: n(r.posts_per_day), cost_usd: n(r.cost_usd) }))
    },
    async remove(id) {
      await rpc('delete_apify_account', { p_id: id })
    },
    async history() {
      return ((await rpc('apify_account_history')) ?? []) as HistoryRow[]
    },
  }
}

/**
 * Cuenta a usar: la activa, la original (webhook sin identificador) o una por id.
 * Sin la migración se opera como antes, con las variables de Vercel. Cualquier
 * otro fallo se propaga: usar otra cuenta "por si acaso" gastaría en la equivocada.
 */
export async function loadAccount(
  store: AccountStore | null,
  which: 'active' | 'original' | { id: string },
  env: Env = process.env,
): Promise<ApifyAccount | null> {
  if (!store) return resolveAccount(null, null, env)
  let rows: AccountRow[]
  try {
    rows = await store.list()
  } catch (err) {
    if (isMissingAccounts(err) && typeof which === 'string') return resolveAccount(null, null, env)
    throw err
  }
  const row = rows.find((r) => (which === 'active' ? r.is_active : which === 'original' ? r.is_original : r.id === which.id))
  if (!row) return null
  return resolveAccount(row, row.token_secret_id ? await store.secrets(row.id) : null, env)
}
