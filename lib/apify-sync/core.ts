// Motor de extracción incremental (Apify → Supabase → Gemini).
//
// Este archivo NO importa nada en tiempo de ejecución salvo node:crypto:
// las dependencias (Supabase, Apify, Gemini) entran por interfaces, para
// poder probar todo el flujo con `node --test` sin red ni node_modules.
//
// Flujo de una corrida (un webhook de Apify):
//   1. beginRun: idempotencia por apify_run_id (webhooks repetidos).
//   2. Se consulta la corrida en la API de Apify (estado autoritativo, no
//      el del payload) y se descarga el dataset completo.
//   3. Ingesta atómica en fb_scraped_posts: aquí se deduplica, ANTES de
//      Gemini. Es barata y entra completa dentro del tiempo de la función.
//   4. Punto de control: solo avanza si la corrida de Apify terminó en
//      SUCCEEDED y la ingesta completa se confirmó. Si falló/expiró, los
//      posts parciales se guardan igual (dedup) pero el checkpoint no se
//      mueve y se cuentan errores consecutivos.
//   5. Procesamiento con lock: toma pendientes de la cola (incluido el
//      rezago de corridas anteriores) y los clasifica con Gemini dentro
//      del presupuesto de tiempo. Lo que no alcanza queda pendiente para
//      la siguiente corrida — nunca se pierde.
import { createHash } from 'node:crypto'
import type { ApifyPost } from '../apify-processing'

// ------------------------------------------------------------------
// Tipos
// ------------------------------------------------------------------

/** Campos del actor apify/facebook-groups-scraper que usamos para deduplicar. */
export type ScrapedPost = ApifyPost & {
  id?: string
  legacyId?: string
  postId?: string
  facebookUrl?: string
  inputUrl?: string
  title?: string
  price?: string
  user?: string | { id?: string; name?: string }
}

export interface IngestRow {
  dedup_key: string
  fb_post_id: string | null
  canonical_url: string | null
  fingerprint: string | null
  content_hash: string
  group_key: string
  author_id: string | null
  posted_at: string | null
  raw: ScrapedPost
  import_batch_id: string | null
}

export type IngestAction = 'new' | 'updated' | 'unchanged'

export interface ClaimedPost {
  id: string
  raw: ScrapedPost
  content_hash: string
  fingerprint: string | null
  is_update: boolean
  target_table: 'properties' | 'demands' | null
  target_id: string | null
  attempts: number
  group_key: string | null
  import_batch_id: string | null
}

export type CompletionResult =
  | 'saved'
  | 'updated'
  | 'ignored'
  | 'duplicate'
  | 'needs_manual_review'
  | 'deferred'
  | 'retry'

export interface Completion {
  id: string
  claimed_hash: string
  result: CompletionResult
  error?: string
  retry_in_seconds?: number
  duplicate_of?: string
  target_table?: 'properties' | 'demands'
  target_id?: string
}

export interface GroupProgress {
  group_key: string
  group_url: string | null
  group_title: string | null
  newest_post_at: string | null
  newest_post_id: string | null
}

export interface RunStats {
  status: 'succeeded' | 'partial' | 'failed' | 'skipped'
  apify_status: string | null
  groups_processed: number
  posts_extracted: number
  posts_new: number
  posts_duplicate: number
  posts_updated: number
  posts_discarded: number
  posts_saved: number
  posts_failed: number
  gemini_requests: number
  backlog_pending: number | null
  checkpoint_advanced: boolean
  processing_skipped_reason: string | null
  error_messages: string[]
  duration_ms: number
}

export interface SyncStore {
  beginRun(apifyRunId: string, eventType: string | null): Promise<{ runId: string; proceed: boolean; reason: string }>
  findImportRequest(apifyRunId: string): Promise<{ id: string; toDate: string | null } | null>
  ingest(runId: string, rows: IngestRow[]): Promise<Array<{ dedup_key: string; action: IngestAction }>>
  advanceCheckpoints(runId: string, groups: GroupProgress[]): Promise<void>
  failCheckpoints(runId: string, groupKeys: string[] | null, error: string): Promise<void>
  acquireLock(name: string, holder: string, ttlSeconds: number): Promise<boolean>
  releaseLock(name: string, holder: string): Promise<void>
  claim(holder: string, limit: number, staleSeconds: number): Promise<ClaimedPost[]>
  complete(holder: string, results: Completion[], maxAttempts: number): Promise<void>
  /** Otra publicación ya resuelta con la misma huella (cross-post entre grupos). */
  findFingerprintMatches(fingerprints: string[], excludeIds: string[]): Promise<Map<string, string>>
  /** Estado de revisión de los registros destino de las actualizaciones. */
  getTargetStates(
    targets: Array<{ table: 'properties' | 'demands'; id: string }>,
  ): Promise<Map<string, 'review' | 'approved'>>
  countBacklog(): Promise<number>
  finishRun(runId: string, stats: RunStats): Promise<void>
}

export interface ApifyRunInfo {
  id: string
  status: string
  actorTaskId: string | null
  defaultDatasetId: string | null
}

export interface ApifySource {
  getRun(runId: string): Promise<ApifyRunInfo>
  getDatasetItems(datasetId: string): Promise<ScrapedPost[]>
  /** URLs de grupos configuradas en el input de la corrida (best effort). */
  getRunGroupUrls(runId: string): Promise<string[]>
}

export type ProcessOutcome =
  | { status: 'saved'; table: 'properties' | 'demands'; id: string | null }
  | { status: 'updated'; table: 'properties' | 'demands'; id: string }
  | { status: 'duplicate' | 'ignored' | 'deferred' | 'stale_target' }
  | { status: 'error'; error: string }

export interface PostProcessor {
  process(
    posts: ScrapedPost[],
    updateTargets: Map<ScrapedPost, { table: 'properties' | 'demands'; id: string }>,
    batchIds: Map<ScrapedPost, string>,
    deadlineMs: number,
  ): Promise<{ outcomes: Map<ScrapedPost, ProcessOutcome>; geminiRequests: number }>
}

export interface SyncConfig {
  /** Si se define, se rechazan corridas de otra Task. */
  expectedTaskId?: string | null
  processingDeadlineMs: number
  claimLimit: number
  lockTtlSeconds: number
  staleClaimSeconds: number
  maxAttempts: number
  ingestChunkSize: number
}

export const DEFAULT_SYNC_CONFIG: Omit<SyncConfig, 'processingDeadlineMs'> = {
  expectedTaskId: null,
  claimLimit: 20,
  lockTtlSeconds: 90, // > maxDuration (60 s): una función muerta libera el lock sola
  staleClaimSeconds: 180,
  maxAttempts: 5,
  ingestChunkSize: 250,
}

export const PROCESSING_LOCK = 'apify-sync-processing'

export class NonRetryableError extends Error {}

// ------------------------------------------------------------------
// Identidad y huellas
// ------------------------------------------------------------------

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

const FB_HOSTS = /^(?:www\.|m\.|mbasic\.|web\.|touch\.)?facebook\.com$/i

export function canonicalizeFacebookUrl(url: string | undefined | null): string | null {
  if (!url) return null
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (!FB_HOSTS.test(parsed.hostname)) return null
  const path = parsed.pathname.replace(/\/+$/, '')
  const group = path.match(/^\/groups\/([^/]+)\/(?:posts|permalink)\/(\d+)/i)
  if (group) return `https://www.facebook.com/groups/${group[1].toLowerCase()}/posts/${group[2]}`
  const keep = ['story_fbid', 'id', 'multi_permalinks', 'fbid']
  const params = new URLSearchParams()
  for (const k of keep) {
    const v = parsed.searchParams.get(k)
    if (v) params.set(k, v)
  }
  const qs = params.toString()
  return `https://www.facebook.com${path.toLowerCase()}${qs ? `?${qs}` : ''}`
}

/** ID original de Facebook. Prioridad: legacyId > postId > URL > id. */
export function extractFacebookPostId(post: ScrapedPost): string | null {
  const direct = [post.legacyId, post.postId].find((v) => typeof v === 'string' && /^\d+$/.test(v))
  if (direct) return direct
  const url = post.url || ''
  const fromUrl =
    url.match(/\/(?:posts|permalink)\/(\d+)/)?.[1] ||
    url.match(/[?&](?:story_fbid|multi_permalinks|fbid)=(\d+)/)?.[1]
  if (fromUrl) return fromUrl
  if (typeof post.id === 'string' && post.id.trim()) return post.id.trim()
  return null
}

export function normalizeText(text: string | undefined | null): string {
  if (!text) return ''
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[​-‍﻿]/g, '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}$]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function getAuthorId(post: ScrapedPost): string | null {
  if (post.user && typeof post.user === 'object' && typeof post.user.id === 'string') return post.user.id
  return null
}

/**
 * Huella del ANUNCIO (no del post): mismo autor + mismo texto normalizado.
 * Sirve para detectar el mismo anuncio publicado en varios grupos. Es
 * coincidencia EXACTA tras normalizar — textos "parecidos" de anuncios
 * distintos nunca colisionan. Textos cortos sin autor no generan huella
 * (demasiado genéricos: "busco casa en renta").
 */
export function computeFingerprint(post: ScrapedPost): string | null {
  const norm = normalizeText(post.text)
  const author = getAuthorId(post)
  if (author && norm.length >= 30) return sha256(`a:${author}|${norm}`)
  if (!author && norm.length >= 120) return sha256(`t:${norm}`)
  return null
}

/**
 * Hash del contenido RELEVANTE para clasificar. No usa las URLs de las
 * fotos: las de fbcdn traen tokens que cambian en cada extracción y
 * marcarían todo como "modificado" (y gastarían Gemini) sin motivo.
 */
export function computeContentHash(post: ScrapedPost): string {
  const photos = Array.isArray(post.attachments)
    ? post.attachments
        .map((a) => (typeof a?.id === 'string' ? a.id : null))
        .filter((v): v is string => Boolean(v))
        .sort()
    : []
  const photoKey = photos.length > 0 ? photos.join(',') : `n${Array.isArray(post.attachments) ? post.attachments.length : 0}`
  return sha256(
    JSON.stringify([normalizeText(post.text), normalizeText(post.title), normalizeText(post.price), photoKey]),
  )
}

export function groupKeyFromUrl(url: string | undefined | null): string | null {
  if (!url) return null
  const m = url.match(/facebook\.com\/groups\/([^/?#]+)/i)
  return m ? `g:${m[1].toLowerCase()}` : null
}

export function getGroupKey(post: ScrapedPost): string {
  return (
    groupKeyFromUrl(post.facebookUrl) ||
    groupKeyFromUrl(post.inputUrl) ||
    groupKeyFromUrl(post.url) ||
    (post.groupTitle ? `t:${normalizeText(post.groupTitle)}` : 'unknown')
  )
}

function toIsoOrNull(value: string | undefined): string | null {
  if (!value) return null
  const t = Date.parse(value)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}

export function toIngestRow(post: ScrapedPost, importBatchId: string | null = null): IngestRow {
  const fbPostId = extractFacebookPostId(post)
  const canonicalUrl = canonicalizeFacebookUrl(post.url)
  const fingerprint = computeFingerprint(post)
  const contentHash = computeContentHash(post)
  const groupKey = getGroupKey(post)
  const dedupKey = fbPostId
    ? `fb:${fbPostId}`
    : canonicalUrl
      ? `url:${canonicalUrl}`
      : fingerprint
        ? `fp:${fingerprint}`
        : `h:${groupKey}:${contentHash}`
  return {
    dedup_key: dedupKey,
    fb_post_id: fbPostId,
    canonical_url: canonicalUrl,
    fingerprint,
    content_hash: contentHash,
    group_key: groupKey,
    author_id: getAuthorId(post),
    posted_at: toIsoOrNull(post.time),
    raw: post,
    import_batch_id: importBatchId,
  }
}

export function computeGroupProgress(rows: IngestRow[], inputGroupUrls: string[]): GroupProgress[] {
  const groups = new Map<string, GroupProgress>()
  for (const url of inputGroupUrls) {
    const key = groupKeyFromUrl(url)
    if (key && !groups.has(key)) {
      groups.set(key, { group_key: key, group_url: url, group_title: null, newest_post_at: null, newest_post_id: null })
    }
  }
  for (const row of rows) {
    const g = groups.get(row.group_key) ?? {
      group_key: row.group_key,
      group_url: row.raw.facebookUrl || row.raw.inputUrl || null,
      group_title: null,
      newest_post_at: null,
      newest_post_id: null,
    }
    g.group_title = g.group_title || row.raw.groupTitle || null
    if (row.posted_at && (!g.newest_post_at || row.posted_at > g.newest_post_at)) {
      g.newest_post_at = row.posted_at
      g.newest_post_id = row.fb_post_id
    }
    groups.set(row.group_key, g)
  }
  return [...groups.values()]
}

// ------------------------------------------------------------------
// Reintentos
// ------------------------------------------------------------------

export function backoffSeconds(attempt: number, baseSeconds = 60, maxSeconds = 3600, random = Math.random): number {
  const exp = Math.min(baseSeconds * 2 ** Math.max(attempt, 0), maxSeconds)
  return Math.round(exp / 2 + random() * (exp / 2)) // "equal jitter"
}

export async function withRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; baseMs?: number; deadlineMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  const { attempts = 3, baseMs = 400, deadlineMs, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = opts
  let lastError: unknown
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      lastError = err
      if (err instanceof NonRetryableError || i === attempts - 1) break
      const wait = baseMs * 2 ** i + Math.floor(Math.random() * baseMs)
      if (deadlineMs && Date.now() + wait > deadlineMs) break
      await sleep(wait)
    }
  }
  throw lastError
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (err && typeof err === 'object' && 'message' in err) return String((err as { message: unknown }).message)
  return String(err)
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

// ------------------------------------------------------------------
// Corrida completa
// ------------------------------------------------------------------

export interface SyncDeps {
  store: SyncStore
  apify: ApifySource
  processor: PostProcessor
  holder: string
  now?: () => number
}

export interface SyncResult extends RunStats {
  runId: string | null
  skipped: boolean
  reason: string
  /** true → responder 5xx para que Apify reenvíe el webhook. */
  retryable: boolean
}

function emptyStats(): RunStats {
  return {
    status: 'succeeded',
    apify_status: null,
    groups_processed: 0,
    posts_extracted: 0,
    posts_new: 0,
    posts_duplicate: 0,
    posts_updated: 0,
    posts_discarded: 0,
    posts_saved: 0,
    posts_failed: 0,
    gemini_requests: 0,
    backlog_pending: null,
    checkpoint_advanced: false,
    processing_skipped_reason: null,
    error_messages: [],
    duration_ms: 0,
  }
}

const TERMINAL_OK = 'SUCCEEDED'
const TERMINAL_STATES = new Set(['SUCCEEDED', 'FAILED', 'TIMED-OUT', 'TIMED_OUT', 'ABORTED'])

export async function runIncrementalSync(
  deps: SyncDeps,
  input: { apifyRunId: string; eventType: string | null },
  config: SyncConfig,
): Promise<SyncResult> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const { store, apify } = deps
  const stats = emptyStats()

  const begin = await withRetry(() => store.beginRun(input.apifyRunId, input.eventType))
  if (!begin.proceed) {
    return { ...stats, status: 'skipped', runId: begin.runId, skipped: true, reason: begin.reason, retryable: false }
  }
  const runId = begin.runId
  let retryable = false

  // ---- Extracción + ingesta ----
  try {
    const run = await withRetry(() => apify.getRun(input.apifyRunId))
    stats.apify_status = run.status
    if (config.expectedTaskId && run.actorTaskId && run.actorTaskId !== config.expectedTaskId) {
      throw new NonRetryableError('La corrida no pertenece a la Task configurada (APIFY_TASK_ID)')
    }
    if (!TERMINAL_STATES.has(run.status)) {
      retryable = true
      throw new Error(`La corrida de Apify aún no termina (estado ${run.status})`)
    }

    const [items, inputGroupUrls, importRequest] = await Promise.all([
      run.defaultDatasetId ? withRetry(() => apify.getDatasetItems(run.defaultDatasetId as string)) : Promise.resolve([]),
      apify.getRunGroupUrls(input.apifyRunId).catch(() => [] as string[]),
      withRetry(() => store.findImportRequest(input.apifyRunId)),
    ])
    stats.posts_extracted = items.length

    // Solo las extracciones manuales con fecha "Hasta" recortan posts.
    let posts = items
    if (importRequest?.toDate) {
      const cutoff = Date.parse(`${importRequest.toDate}T23:59:59`)
      posts = items.filter((p) => !p.time || Date.parse(p.time) <= cutoff)
      stats.posts_discarded += items.length - posts.length
    }

    const rows = posts.map((p) => toIngestRow(p, importRequest?.id ?? null))
    for (const part of chunk(rows, config.ingestChunkSize)) {
      const results = await withRetry(() => store.ingest(runId, part))
      for (const r of results) {
        if (r.action === 'new') stats.posts_new++
        else if (r.action === 'updated') stats.posts_updated++
        else stats.posts_duplicate++
      }
    }
    // Repetidos dentro del mismo dataset colapsan en la ingesta.
    stats.posts_duplicate += Math.max(rows.length - (stats.posts_new + stats.posts_updated + stats.posts_duplicate), 0)

    const groups = computeGroupProgress(rows, inputGroupUrls)
    stats.groups_processed = groups.length

    if (run.status === TERMINAL_OK) {
      await withRetry(() => store.advanceCheckpoints(runId, groups))
      stats.checkpoint_advanced = true
    } else {
      // Corrida incompleta: lo extraído quedó guardado (dedup), pero el
      // checkpoint NO avanza.
      stats.status = 'partial'
      stats.error_messages.push(`Apify terminó en ${run.status}: checkpoint sin avanzar`)
      await withRetry(() =>
        store.failCheckpoints(runId, groups.length > 0 ? groups.map((g) => g.group_key) : null, `Apify ${run.status}`),
      )
    }
  } catch (err) {
    stats.status = 'failed'
    stats.error_messages.push(errorMessage(err))
    if (!(err instanceof NonRetryableError)) retryable = true
    await store.failCheckpoints(runId, null, errorMessage(err)).catch(() => undefined)
  }

  // ---- Procesamiento (también drena el rezago de corridas anteriores) ----
  if (stats.status !== 'failed') {
    await processQueue(deps, config, stats).catch((err) => {
      stats.error_messages.push(`Procesamiento: ${errorMessage(err)}`)
    })
  }

  stats.backlog_pending = await store.countBacklog().catch(() => null)
  stats.duration_ms = now() - startedAt
  await withRetry(() => store.finishRun(runId, stats)).catch((err) => {
    console.error('No se pudo cerrar el registro de la corrida:', errorMessage(err))
  })

  return { ...stats, runId, skipped: false, reason: begin.reason, retryable: stats.status === 'failed' && retryable }
}

/**
 * Solo procesa la cola (sin extraer). Lo usa el botón "Procesar pendientes"
 * del panel para drenar el rezago sin gastar resultados de Apify.
 */
export async function drainQueue(deps: SyncDeps, config: SyncConfig): Promise<RunStats> {
  const stats = emptyStats()
  await processQueue(deps, config, stats)
  stats.backlog_pending = await deps.store.countBacklog().catch(() => null)
  return stats
}

async function processQueue(deps: SyncDeps, config: SyncConfig, stats: RunStats): Promise<void> {
  const { store, processor, holder } = deps
  const now = deps.now ?? Date.now
  if (now() >= config.processingDeadlineMs) {
    stats.processing_skipped_reason = 'sin tiempo disponible'
    return
  }
  const gotLock = await withRetry(() => store.acquireLock(PROCESSING_LOCK, holder, config.lockTtlSeconds))
  if (!gotLock) {
    // Otra ejecución está clasificando: no interferimos. Lo ingerido queda
    // en la cola y lo tomará esa ejecución o la siguiente.
    stats.processing_skipped_reason = 'otra ejecución tiene el lock'
    return
  }
  try {
    const claimed = await withRetry(() => store.claim(holder, config.claimLimit, config.staleClaimSeconds))
    if (claimed.length === 0) return
    const completions: Completion[] = []
    const done = (c: Completion) => completions.push(c)

    // 1. Cross-post: misma huella ya resuelta en otra publicación.
    const fps = claimed.filter((c) => !c.is_update && c.fingerprint).map((c) => c.fingerprint as string)
    const matches = fps.length > 0 ? await store.findFingerprintMatches(fps, claimed.map((c) => c.id)) : new Map()

    // 2. Estado de los destinos de las actualizaciones.
    const updateTargets = claimed
      .filter((c) => c.is_update && c.target_table && c.target_id)
      .map((c) => ({ table: c.target_table as 'properties' | 'demands', id: c.target_id as string }))
    const targetStates = updateTargets.length > 0 ? await store.getTargetStates(updateTargets) : new Map()

    const toProcess: ScrapedPost[] = []
    const byPost = new Map<ScrapedPost, ClaimedPost>()
    const targetsForProcessor = new Map<ScrapedPost, { table: 'properties' | 'demands'; id: string }>()
    const batchIds = new Map<ScrapedPost, string>()
    const seenFingerprints = new Map<string, string>()

    for (const c of claimed) {
      if (!c.is_update && c.fingerprint) {
        const prior = matches.get(c.fingerprint)
        if (prior) {
          done({ id: c.id, claimed_hash: c.content_hash, result: 'duplicate', duplicate_of: prior })
          stats.posts_duplicate++
          continue
        }
        if (seenFingerprints.has(c.fingerprint)) {
          // Mismo anuncio en este mismo lote: se pospone (sin gastar intento)
          // hasta que el primero quede resuelto. Si el primero fallara, este
          // se clasifica por sí mismo — nunca se pierde por ser "copia".
          done({ id: c.id, claimed_hash: c.content_hash, result: 'deferred' })
          continue
        }
        seenFingerprints.set(c.fingerprint, c.id)
      }
      if (c.is_update && c.target_table && c.target_id) {
        const state = targetStates.get(c.target_id)
        if (state === 'approved') {
          // Ya publicado por el operador: no se sobrescribe automáticamente.
          done({ id: c.id, claimed_hash: c.content_hash, result: 'needs_manual_review' })
          continue
        }
        if (state === 'review') targetsForProcessor.set(c.raw, { table: c.target_table, id: c.target_id })
        // state undefined → el registro destino se borró: se trata como nuevo.
      }
      toProcess.push(c.raw)
      byPost.set(c.raw, c)
      if (c.import_batch_id) batchIds.set(c.raw, c.import_batch_id)
    }

    if (toProcess.length > 0) {
      const { outcomes, geminiRequests } = await processor.process(
        toProcess,
        targetsForProcessor,
        batchIds,
        config.processingDeadlineMs,
      )
      stats.gemini_requests += geminiRequests
      for (const post of toProcess) {
        const c = byPost.get(post) as ClaimedPost
        const o = outcomes.get(post) ?? { status: 'deferred' as const }
        const base = { id: c.id, claimed_hash: c.content_hash }
        switch (o.status) {
          case 'saved':
            stats.posts_saved++
            done({ ...base, result: 'saved', target_table: o.table, target_id: o.id ?? undefined })
            break
          case 'updated':
            done({ ...base, result: 'updated', target_table: o.table, target_id: o.id })
            break
          case 'duplicate':
            stats.posts_duplicate++
            done({ ...base, result: 'duplicate' })
            break
          case 'ignored':
            stats.posts_discarded++
            done({ ...base, result: 'ignored' })
            break
          case 'stale_target':
            done({ ...base, result: 'needs_manual_review' })
            break
          case 'deferred':
            done({ ...base, result: 'deferred' })
            break
          case 'error':
            stats.posts_failed++
            stats.error_messages.push(o.error.slice(0, 200))
            done({
              ...base,
              result: 'retry',
              error: o.error,
              retry_in_seconds: backoffSeconds(c.attempts),
            })
            break
        }
      }
    }

    await withRetry(() => store.complete(holder, completions, config.maxAttempts))
  } finally {
    await store.releaseLock(PROCESSING_LOCK, holder).catch(() => undefined)
  }
}
