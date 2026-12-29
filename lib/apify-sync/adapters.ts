// Implementaciones reales de las interfaces de core.ts (Supabase, Apify,
// Gemini). Solo servidor: usan service_role y APIFY_TOKEN.
import type { SupabaseClient } from '@supabase/supabase-js'
import { processApifyPosts, type ApifyPost, type PostContext } from '@/lib/apify-processing'
import { PUBLIC_LISTING_DAYS } from '@/lib/listing-expiry'
import type { ApifyRunUsage } from './cost'
import { DEFAULT_DAILY_LIMIT, type GeminiQuota } from './gemini'
import type { LaunchRequests } from './launch'
import type { LedgerStore } from './ledger'
import type { PlanRow, PlanStore } from './planner-service'
import { usdPerPostFrom } from './control'
import {
  NonRetryableError,
  type ApifyRunInfo,
  type ApifySource,
  type ClaimedPost,
  type Completion,
  type GroupProgress,
  type IngestAction,
  type IngestRow,
  type PostProcessor,
  type RecoveryCandidate,
  type RunInput,
  type RunStats,
  type ScrapedPost,
  type SyncStore,
} from './core'

function fail(context: string, error: { message?: string; code?: string } | null): never {
  throw new Error(`${context}: ${error?.message ?? 'error desconocido'}${error?.code ? ` (${error.code})` : ''}`)
}

/** `accountId` identifica de qué cuenta es cada corrida (null: aún sin migración de cuentas). */
export function createSupabaseSyncStore(admin: SupabaseClient, accountId: string | null = null): SyncStore {
  return {
    async beginRun(apifyRunId, eventType) {
      const { data, error } = await admin
        .rpc('begin_apify_sync_run', { p_apify_run_id: apifyRunId, p_event_type: eventType, ...(accountId ? { p_account_id: accountId } : {}) })
        .single()
      if (error || !data) fail('begin_apify_sync_run', error)
      const row = data as { run_id: string; proceed: boolean; reason: string }
      return { runId: row.run_id, proceed: row.proceed, reason: row.reason }
    },

    async resolveImportRequest(apifyRunId, runStartedAt, newerThan, groupUrls) {
      const { data, error } = await admin.rpc('resolve_import_request', {
        p_apify_run_id: apifyRunId,
        p_run_started_at: runStartedAt,
        p_newer_than: newerThan,
        p_group_urls: groupUrls,
        ...(accountId ? { p_account_id: accountId } : {}),
      })
      if (error) fail('resolve_import_request', error)
      const row = (data as Array<{ id: string; kind: 'manual' | 'recovery' | 'scheduled'; group_key: string | null }> | null)?.[0]
      return row ? { id: row.id, kind: row.kind, groupKey: row.group_key } : null
    },

    async completeImportRequest(id) {
      const { error } = await admin.from('import_requests').update({ completed_at: new Date().toISOString() }).eq('id', id)
      if (error) fail('import_requests (completar)', error)
    },

    async ingest(runId, rows: IngestRow[]) {
      const { data, error } = await admin.rpc('ingest_fb_scraped_posts', { p_run_id: runId, p_posts: rows })
      if (error) fail('ingest_fb_scraped_posts', error)
      return (data ?? []) as Array<{ dedup_key: string; action: IngestAction }>
    },

    async advanceCheckpoints(runId, groups: GroupProgress[]) {
      if (groups.length === 0) return
      const { error } = await admin.rpc('advance_fb_group_checkpoints', { p_run_id: runId, p_groups: groups })
      if (error) fail('advance_fb_group_checkpoints', error)
    },

    async failCheckpoints(runId, groupKeys, message) {
      const { error } = await admin.rpc('fail_fb_group_checkpoints', {
        p_run_id: runId,
        p_group_keys: groupKeys,
        p_error: message,
      })
      if (error) fail('fail_fb_group_checkpoints', error)
    },

    async acquireLock(name, holder, ttlSeconds) {
      const { data, error } = await admin.rpc('acquire_apify_sync_lock', {
        p_name: name,
        p_holder: holder,
        p_ttl_seconds: ttlSeconds,
      })
      if (error) fail('acquire_apify_sync_lock', error)
      return data === true
    },

    async releaseLock(name, holder) {
      const { error } = await admin.rpc('release_apify_sync_lock', { p_name: name, p_holder: holder })
      if (error) fail('release_apify_sync_lock', error)
    },

    async claim(holder, limit, staleSeconds) {
      const { data, error } = await admin.rpc('claim_fb_scraped_posts', {
        p_holder: holder,
        p_limit: limit,
        p_stale_seconds: staleSeconds,
      })
      if (error) fail('claim_fb_scraped_posts', error)
      return (data ?? []) as ClaimedPost[]
    },

    async complete(holder, results: Completion[], maxAttempts) {
      if (results.length === 0) return
      const { error } = await admin.rpc('complete_fb_scraped_posts', {
        p_holder: holder,
        p_results: results,
        p_max_attempts: maxAttempts,
      })
      if (error) fail('complete_fb_scraped_posts', error)
    },

    async findFingerprintMatches(fingerprints, excludeIds) {
      const { data, error } = await admin
        .from('fb_scraped_posts')
        .select('id, fingerprint')
        .in('fingerprint', [...new Set(fingerprints)])
        .in('status', ['saved', 'updated', 'ignored', 'duplicate', 'needs_manual_review'])
        // Si el mismo anuncio reaparece cuando el anterior ya venció, se vuelve a evaluar.
        .gte('first_seen_at', new Date(Date.now() - PUBLIC_LISTING_DAYS * 86_400_000).toISOString())
        .not('id', 'in', `(${excludeIds.join(',')})`)
      if (error) fail('fb_scraped_posts (huellas)', error)
      const map = new Map<string, string>()
      for (const row of data ?? []) map.set(row.fingerprint as string, row.id as string)
      return map
    },

    async getTargetStates(targets) {
      const states = new Map<string, 'review' | 'approved'>()
      for (const table of ['properties', 'demands'] as const) {
        const ids = targets.filter((t) => t.table === table).map((t) => t.id)
        if (ids.length === 0) continue
        const { data, error } = await admin.from(table).select('id, needs_review').in('id', ids)
        if (error) fail(`${table} (estado de revisión)`, error)
        for (const row of data ?? []) states.set(row.id as string, row.needs_review ? 'review' : 'approved')
      }
      return states
    },

    async backlog() {
      const [{ count, error }, oldest] = await Promise.all([
        admin.from('fb_scraped_posts').select('id', { count: 'exact' }).in('status', ['pending', 'processing']).limit(0),
        admin
          .from('fb_scraped_posts')
          .select('first_seen_at')
          .in('status', ['pending', 'processing'])
          .order('first_seen_at', { ascending: true })
          .limit(1)
          .maybeSingle(),
      ])
      if (error) fail('fb_scraped_posts (rezago)', error)
      if (oldest.error) fail('fb_scraped_posts (antigüedad)', oldest.error)
      return { count: count ?? 0, oldestAt: (oldest.data?.first_seen_at as string | undefined) ?? null }
    },

    async listRecoveryCandidates(): Promise<RecoveryCandidate[]> {
      const [{ data, error }, active, wanted] = await Promise.all([
        admin
          .from('fb_group_checkpoints')
          .select('group_key, group_url, recovery_from, recovery_attempts')
          .eq('needs_recovery', true)
          .eq('recovery_blocked', false),
        activeRecoveries(admin),
        accountId ? admin.from('fb_groups').select('group_key').eq('status', 'active').is('deleted_at', null) : null,
      ])
      if (wanted?.error) fail('fb_groups (activos)', wanted.error)
      // Un grupo en pausa o eliminado no se recupera: sería gastar en lo que ya no se quiere.
      const keep = wanted?.data ? new Set(wanted.data.map((g) => g.group_key as string)) : null
      if (error) fail('fb_group_checkpoints (recuperación)', error)
      const busy = new Set(active.map((r) => r.group_key))
      return ((data ?? []) as RecoveryCandidate[]).filter((c) => !busy.has(c.group_key) && (!keep || keep.has(c.group_key)))
    },

    async recoveryUsage(sinceIso) {
      const [{ count, error }, active] = await Promise.all([
        admin
          .from('import_requests')
          .select('id', { count: 'exact' })
          .eq('kind', 'recovery')
          .neq('status', 'failed')
          .gte('created_at', sinceIso)
          .limit(0),
        activeRecoveries(admin),
      ])
      if (error) fail('import_requests (uso)', error)
      return { launchedSince: count ?? 0, active: active.length }
    },

    async createLaunchRequest(kind, groupKey, input) {
      const { data, error } = await admin
        .from('import_requests')
        .insert({ kind, status: 'launching', group_key: groupKey, requested_input: input, ...(accountId ? { account_id: accountId } : {}) })
        .select('id')
        .single()
      if (error || !data) fail('import_requests (crear)', error)
      return (data as { id: string }).id
    },

    async linkLaunchRequest(id, apifyRunId) {
      // Si el webhook ya la vinculó (llegó antes), no hay nada que hacer.
      const { error } = await admin
        .from('import_requests')
        .update({ apify_run_id: apifyRunId, status: 'linked' })
        .eq('id', id)
        .is('apify_run_id', null)
      if (error && error.code !== '23505') fail('import_requests (vincular)', error)
    },

    async failLaunchRequest(id) {
      const { error } = await admin.from('import_requests').update({ status: 'failed' }).eq('id', id).is('apify_run_id', null)
      if (error) fail('import_requests (fallo)', error)
    },

    async blockRecovery(groupKey) {
      const { error } = await admin.rpc('block_fb_group_recovery', { p_group_key: groupKey })
      if (error) fail('block_fb_group_recovery', error)
    },

    async findStaleRuns(olderThanMinutes, limit) {
      let query = admin.from('apify_sync_runs').select('apify_run_id').eq('status', 'running')
      // Con el token de otra cuenta Apify respondería 404 y se darían por perdidas.
      if (accountId) query = query.eq('account_id', accountId)
      const { data, error } = await query
        .lt('started_at', new Date(Date.now() - olderThanMinutes * 60_000).toISOString())
        .order('started_at', { ascending: true })
        .limit(limit)
      if (error) fail('apify_sync_runs (interrumpidas)', error)
      return ((data ?? []) as Array<{ apify_run_id: string }>).map((r) => r.apify_run_id)
    },

    async finishRun(runId, { group_stats, ...stats }: RunStats) {
      const { error } = await admin
        .from('apify_sync_runs')
        .update({
          ...stats,
          ...(accountId ? { group_stats } : {}),
          error_messages: stats.error_messages.slice(0, 20),
          finished_at: new Date().toISOString(),
        })
        .eq('id', runId)
      if (error) fail('apify_sync_runs', error)
    },
  }
}

// Recuperaciones lanzadas que aún no terminan (2 h máx.: si el webhook
// nunca llegó, deja de bloquear al grupo).
async function activeRecoveries(admin: SupabaseClient): Promise<Array<{ group_key: string }>> {
  const { data, error } = await admin
    .from('import_requests')
    .select('group_key')
    .eq('kind', 'recovery')
    .in('status', ['launching', 'linked'])
    .is('completed_at', null)
    .gte('created_at', new Date(Date.now() - 2 * 3_600_000).toISOString())
  if (error) fail('import_requests (activas)', error)
  return (data ?? []) as Array<{ group_key: string }>
}

// ------------------------------------------------------------------
// Apify REST API. El token va en el header Authorization, no en la URL.
// ------------------------------------------------------------------

const APIFY_API = 'https://api.apify.com/v2'
const DATASET_PAGE = 1000
const DATASET_MAX_ITEMS = 5000

async function apifyFetch(path: string, token: string, timeoutMs = 15_000, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${APIFY_API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      signal: controller.signal,
      cache: 'no-store',
    })
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new NonRetryableError(`Apify respondió HTTP ${res.status} en ${path.split('?')[0]}`)
    }
    if (!res.ok) throw new Error(`Apify respondió HTTP ${res.status} en ${path.split('?')[0]}`)
    return res
  } finally {
    clearTimeout(timer)
  }
}

// APIFY_TASK_ID puede venir como "usuario~nombre"; actorTaskId de una
// corrida es el ID real. Se resuelve una vez por instancia.
const taskIdCache = new Map<string, string>()
/** Planes diarios y su avance. */
export function createPlanStore(admin: SupabaseClient): PlanStore {
  const COLUMNS = 'id, plan_date, status, budget, decisions, batches, reason'
  return {
    async plan(date) {
      const { data, error } = await admin.from('extraction_plans').select(COLUMNS).eq('plan_date', date).maybeSingle()
      if (error) fail('extraction_plans', error)
      return data as unknown as PlanRow | null
    },
    async createPlan(p) {
      const { data, error } = await admin.from('extraction_plans').insert(p).select(COLUMNS).single()
      if (error?.code === '23505') return null
      if (error) fail('extraction_plans (crear)', error)
      return data as unknown as PlanRow
    },
    async savePlan(id, patch) {
      const { error } = await admin.from('extraction_plans').update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id)
      if (error) fail('extraction_plans (guardar)', error)
    },
    async finishPlan(id, status, reason) {
      const { error } = await admin.from('extraction_plans').update({ status, reason, updated_at: new Date().toISOString() }).eq('id', id)
      if (error) fail('extraction_plans (cerrar)', error)
    },
    async planRequests(planId) {
      const { data, error } = await admin.from('import_requests').select('plan_batch, status, completed_at, created_at, apify_run_id').eq('plan_id', planId)
      if (error) fail('import_requests (plan)', error)
      const rows = (data ?? []) as Array<{ plan_batch: number; status: string; completed_at: string | null; created_at: string; apify_run_id: string | null }>
      // Una corrida que terminó mal no completa su solicitud, pero sí deja su registro.
      const runIds = rows.filter((r) => !r.completed_at && r.apify_run_id).map((r) => r.apify_run_id as string)
      const ended = runIds.length > 0 ? await admin.from('apify_sync_runs').select('apify_run_id').in('apify_run_id', runIds).neq('status', 'running') : null
      if (ended?.error) fail('apify_sync_runs (plan)', ended.error)
      const done = new Set((ended?.data ?? []).map((r) => r.apify_run_id as string))
      return rows.map((r) => ({ batch: r.plan_batch, started: r.status !== 'failed', created_at: r.created_at, finished: Boolean(r.completed_at) || r.status === 'failed' || (r.apify_run_id !== null && done.has(r.apify_run_id)) }))
    },
    async gaps() {
      const { data, error } = await admin.from('fb_group_checkpoints').select('group_key, recovery_from').eq('needs_recovery', true).not('recovery_from', 'is', null)
      if (error) fail('fb_group_checkpoints (huecos)', error)
      return new Map((data ?? []).map((r) => [r.group_key as string, r.recovery_from as string]))
    },
  }
}

const openReserves = (admin: SupabaseClient, accountId: string) =>
  admin
    .from('import_requests')
    .select('id, apify_run_id, created_at, max_cost_usd, cost_usd, cost_since, other_usage_usd, usage_usd')
    .eq('account_id', accountId)
    .in('status', ['launching', 'linked'])
    .is('settled_at', null)
    .order('created_at', { ascending: true })

/** Reservas de crédito, sobre las mismas solicitudes. */
export function createLedgerStore(admin: SupabaseClient): LedgerStore {
  const base = createSupabaseSyncStore(admin)
  const set = async (ids: string[], patch: Record<string, unknown>) => {
    const { error } = await admin.from('import_requests').update(patch).in('id', ids)
    if (error) fail('import_requests (conciliar)', error)
  }
  return {
    async openReserves(accountId) {
      const { data, error } = await openReserves(admin, accountId)
      if (error) fail('import_requests (reservas)', error)
      return (data ?? []).map((r) => ({ id: r.id as string, runId: r.apify_run_id as string | null, createdAt: r.created_at as string, costUsd: r.cost_usd === null ? null : Number(r.cost_usd), costSince: r.cost_since as string | null, otherUsd: Number(r.other_usage_usd ?? 0), usageUsd: Number(r.usage_usd ?? 0) }))
    },
    async knownRuns(runIds) {
      const { data, error } = await admin.from('import_requests').select('apify_run_id').in('apify_run_id', runIds)
      if (error) fail('import_requests (corridas)', error)
      return new Set((data ?? []).map((r) => r.apify_run_id as string))
    },
    link: base.linkLaunchRequest,
    fail: base.failLaunchRequest,
    observeCost: (id, costUsd, at) => set([id], { cost_usd: costUsd, cost_since: at }),
    settle: (ids) => set(ids, { settled_at: new Date().toISOString() }),
  }
}

/** Solicitudes de extracción, cada una con su cuenta. */
export function createLaunchRequests(admin: SupabaseClient): LaunchRequests {
  return {
    async create(r) {
      const { data, error } = await admin
        .from('import_requests')
        .insert({ kind: r.kind, status: 'launching', from_date: r.from ?? null, to_date: r.to ?? null, requested_input: r.input, ...(r.accountId ? { account_id: r.accountId, max_cost_usd: r.maxCostUsd, other_usage_usd: r.otherUsd, usage_usd: r.usageUsd } : {}), ...(r.plan ? { plan_id: r.plan.id, plan_batch: r.plan.batch } : {}) })
        .select('id')
        .single()
      if (error || !data) fail('import_requests (crear)', error)
      return (data as { id: string }).id
    },
    link: (id, runId) => createSupabaseSyncStore(admin).linkLaunchRequest(id, runId),
    fail: (id) => createSupabaseSyncStore(admin).failLaunchRequest(id),
    async manualInProgress() {
      const { count, error } = await admin
        .from('import_requests')
        .select('id', { count: 'exact' })
        .eq('kind', 'manual')
        .in('status', ['launching', 'linked'])
        .is('completed_at', null)
        .gte('created_at', new Date(Date.now() - 10 * 60_000).toISOString())
        .limit(0)
      if (error) fail('import_requests (en curso)', error)
      return (count ?? 0) > 0
    },
    async committedUsd(accountId) {
      if (!accountId) return 0
      const { data, error } = await openReserves(admin, accountId)
      if (error) fail('import_requests (reservas)', error)
      return (data ?? []).reduce((n, r) => n + Number(r.max_cost_usd ?? 0), 0)
    },
  }
}

export async function resolveApifyTaskId(token: string, taskIdOrName: string): Promise<string> {
  if (!taskIdOrName.includes('~')) return taskIdOrName
  const cached = taskIdCache.get(taskIdOrName)
  if (cached) return cached
  const res = await apifyFetch(`/actor-tasks/${encodeURIComponent(taskIdOrName)}`, token)
  const body = (await res.json()) as { data?: { id?: string } }
  if (!body.data?.id) throw new NonRetryableError('No se pudo resolver APIFY_TASK_ID')
  taskIdCache.set(taskIdOrName, body.data.id)
  return body.data.id
}

function isAtChargeLimit(run: Record<string, unknown>): boolean {
  const cap = Number((run.options as { maxTotalChargeUsd?: unknown } | undefined)?.maxTotalChargeUsd)
  const spent = Number(run.usageTotalUsd)
  // A menos de una publicación del tope ya no cabe otra.
  return cap > 0 && spent > 0 && cap - spent < 0.007
}

export interface TaskRunUsage extends ApifyRunUsage {
  id: string
}

/** Corridas recientes de la Task con su costo facturado. */
export async function fetchTaskRunUsage(token: string, taskId: string, limit = 1000): Promise<TaskRunUsage[]> {
  const res = await apifyFetch(`/actor-tasks/${encodeURIComponent(taskId)}/runs?limit=${limit}&desc=true`, token, 5_000)
  const items = ((await res.json())?.data?.items ?? []) as Array<{
    id?: string
    startedAt?: string
    usageTotalUsd?: number | null
    meta?: { origin?: string | null }
  }>
  return items
    .filter((r): r is typeof r & { id: string; startedAt: string } => typeof r.id === 'string' && typeof r.startedAt === 'string')
    .map((r) => ({ id: r.id, startedAt: r.startedAt, usageTotalUsd: r.usageTotalUsd, origin: r.meta?.origin ?? null }))
}

/** Guarda el costo de cada corrida: Apify solo conserva las recientes. Nunca lanza. */
export async function saveRunCosts(admin: SupabaseClient, accountId: string | null, usage: TaskRunUsage[]): Promise<void> {
  if (!accountId) return
  const costs = Object.fromEntries(
    usage.filter((u) => typeof u.usageTotalUsd === 'number' && u.usageTotalUsd >= 0).map((u) => [u.id, u.usageTotalUsd]),
  )
  if (Object.keys(costs).length === 0) return
  const { error } = await admin.rpc('record_apify_run_costs', { p_account_id: accountId, p_costs: costs })
  if (error) console.warn('No se pudo guardar el costo de las corridas:', error.message)
}

/** Costo por publicación medido en las últimas corridas con costo registrado. */
export async function loadUsdPerPost(admin: SupabaseClient): Promise<number> {
  const { data } = await admin
    .from('apify_sync_runs')
    .select('posts_extracted, cost_usd')
    .not('cost_usd', 'is', null)
    .order('started_at', { ascending: false })
    .limit(50)
  return usdPerPostFrom((data ?? []) as Array<{ posts_extracted: number; cost_usd: number | null }>)
}

/** `launchRun` lo aporta quien puede gastar (launch.ts); sin él, esta fuente solo lee. */
export function createApifySource(token: string, taskId: string, launchRun?: ApifySource['launchRun']): ApifySource {
  return {
    async getRun(runId): Promise<ApifyRunInfo> {
      const res = await apifyFetch(`/actor-runs/${encodeURIComponent(runId)}`, token)
      const body = (await res.json()) as { data?: Record<string, unknown> }
      const d = body.data ?? {}
      return {
        id: String(d.id ?? runId),
        status: String(d.status ?? 'UNKNOWN'),
        actorTaskId: (d.actorTaskId as string | undefined) ?? null,
        defaultDatasetId: (d.defaultDatasetId as string | undefined) ?? null,
        startedAt: (d.startedAt as string | undefined) ?? null,
        chargeLimitReached: isAtChargeLimit(d),
      }
    },

    async getDatasetItems(datasetId) {
      const items: ScrapedPost[] = []
      for (let offset = 0; offset < DATASET_MAX_ITEMS; offset += DATASET_PAGE) {
        const res = await apifyFetch(
          `/datasets/${encodeURIComponent(datasetId)}/items?clean=1&format=json&offset=${offset}&limit=${DATASET_PAGE}`,
          token,
        )
        const page = (await res.json()) as ScrapedPost[]
        items.push(...page)
        if (page.length < DATASET_PAGE) break
      }
      return items
    },

    async getRunInput(runId): Promise<RunInput> {
      const res = await apifyFetch(`/actor-runs/${encodeURIComponent(runId)}/key-value-store/records/INPUT`, token)
      const input = (await res.json()) as {
        startUrls?: Array<{ url?: string } | string>
        onlyPostsNewerThan?: string
        resultsLimit?: number | string
      }
      const limit = Number(input.resultsLimit)
      return {
        startUrls: (input.startUrls ?? [])
          .map((u) => (typeof u === 'string' ? u : u?.url))
          .filter((u): u is string => typeof u === 'string'),
        onlyPostsNewerThan: typeof input.onlyPostsNewerThan === 'string' ? input.onlyPostsNewerThan : null,
        resultsLimit: Number.isFinite(limit) && limit > 0 ? limit : null,
      }
    },

    launchRun: launchRun ?? (() => Promise.reject(new NonRetryableError('Esta ejecución no puede lanzar corridas'))),
  }
}

// ------------------------------------------------------------------
// Clasificación: reutiliza processApifyPosts (Gemini + inserción).
// ------------------------------------------------------------------

/** Cuenta y freno de Gemini, compartidos por todas las instancias. */
export function createGeminiQuota(admin: SupabaseClient): GeminiQuota {
  const configured = Number(process.env.GEMINI_DAILY_LIMIT)
  const limit = Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : DEFAULT_DAILY_LIMIT
  return {
    async take() {
      const { data, error } = await admin.rpc('take_gemini_request', { p_daily_limit: limit })
      if (error) fail('take_gemini_request', error)
      const r = data as { ok: boolean; why: 'limite_diario' | 'pausa' | null; wait_seconds: number }
      return r.ok ? { ok: true } : { ok: false, why: r.why ?? 'pausa', waitSeconds: r.wait_seconds }
    },
    async pause(seconds) {
      const { data, error } = await admin.rpc('pause_gemini', { p_seconds: seconds })
      if (error) fail('pause_gemini', error)
      return Number(data)
    },
    async succeeded() {
      const { error } = await admin.rpc('gemini_succeeded')
      if (error) fail('gemini_succeeded', error)
    },
  }
}

export function createGeminiProcessor(admin: SupabaseClient, geminiKey: string): PostProcessor {
  return {
    async process(posts, updateTargets, batchIds, deadlineMs, sourceKeys, contexts) {
      const result = await processApifyPosts(posts as ApifyPost[], admin, geminiKey, createGeminiQuota(admin), {
        deadlineMs,
        batchIds: batchIds as Map<ApifyPost, string>,
        sourceKeys: sourceKeys as Map<ApifyPost, string>,
        contexts: contexts as Map<ApifyPost, PostContext>,
        updateTargets: updateTargets as Map<ApifyPost, { table: 'properties' | 'demands'; id: string }>,
      })
      return { outcomes: result.outcomes, geminiRequests: result.geminiRequests }
    },
  }
}
