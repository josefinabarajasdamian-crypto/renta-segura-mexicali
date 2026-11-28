// Implementaciones reales de las interfaces de core.ts (Supabase, Apify,
// Gemini). Solo servidor: usan service_role y APIFY_TOKEN.
import type { SupabaseClient } from '@supabase/supabase-js'
import { processApifyPosts, type ApifyPost } from '@/lib/apify-processing'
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
  type RunStats,
  type ScrapedPost,
  type SyncStore,
} from './core'

function fail(context: string, error: { message?: string; code?: string } | null): never {
  throw new Error(`${context}: ${error?.message ?? 'error desconocido'}${error?.code ? ` (${error.code})` : ''}`)
}

export function createSupabaseSyncStore(admin: SupabaseClient): SyncStore {
  return {
    async beginRun(apifyRunId, eventType) {
      const { data, error } = await admin
        .rpc('begin_apify_sync_run', { p_apify_run_id: apifyRunId, p_event_type: eventType })
        .single()
      if (error || !data) fail('begin_apify_sync_run', error)
      const row = data as { run_id: string; proceed: boolean; reason: string }
      return { runId: row.run_id, proceed: row.proceed, reason: row.reason }
    },

    async findImportRequest(apifyRunId) {
      const { data, error } = await admin
        .from('import_requests')
        .select('id, to_date')
        .eq('apify_run_id', apifyRunId)
        .maybeSingle()
      if (error) fail('import_requests', error)
      return data ? { id: data.id as string, toDate: (data.to_date as string | null) ?? null } : null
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

    async countBacklog() {
      const { count, error } = await admin
        .from('fb_scraped_posts')
        .select('id', { count: 'exact', head: true })
        .in('status', ['pending', 'processing'])
      if (error) fail('fb_scraped_posts (rezago)', error)
      return count ?? 0
    },

    async finishRun(runId, stats: RunStats) {
      const { error } = await admin
        .from('apify_sync_runs')
        .update({
          ...stats,
          error_messages: stats.error_messages.slice(0, 20),
          finished_at: new Date().toISOString(),
        })
        .eq('id', runId)
      if (error) fail('apify_sync_runs', error)
    },
  }
}

// ------------------------------------------------------------------
// Apify REST API. El token va en el header Authorization, no en la URL.
// ------------------------------------------------------------------

const APIFY_API = 'https://api.apify.com/v2'
const DATASET_PAGE = 1000
const DATASET_MAX_ITEMS = 5000

async function apifyFetch(path: string, token: string, timeoutMs = 15_000): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`${APIFY_API}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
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

export function createApifySource(token: string): ApifySource {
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

    async getRunGroupUrls(runId) {
      const res = await apifyFetch(`/actor-runs/${encodeURIComponent(runId)}/key-value-store/records/INPUT`, token)
      const input = (await res.json()) as { startUrls?: Array<{ url?: string } | string> }
      return (input.startUrls ?? [])
        .map((u) => (typeof u === 'string' ? u : u?.url))
        .filter((u): u is string => typeof u === 'string')
    },
  }
}

// ------------------------------------------------------------------
// Clasificación: reutiliza processApifyPosts (Gemini + inserción).
// ------------------------------------------------------------------

export function createGeminiProcessor(admin: SupabaseClient, geminiKey: string): PostProcessor {
  return {
    async process(posts, updateTargets, batchIds, deadlineMs) {
      const result = await processApifyPosts(posts as ApifyPost[], null, admin, geminiKey, {
        deadlineMs,
        batchIds: batchIds as Map<ApifyPost, string>,
        updateTargets: updateTargets as Map<ApifyPost, { table: 'properties' | 'demands'; id: string }>,
      })
      return { outcomes: result.outcomes, geminiRequests: result.geminiRequests }
    },
  }
}
