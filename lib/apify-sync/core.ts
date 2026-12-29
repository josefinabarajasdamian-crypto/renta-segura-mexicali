// Motor de extracción incremental (Apify → Supabase → Gemini).
//
// Este archivo NO importa nada en tiempo de ejecución salvo node:crypto:
// las dependencias (Supabase, Apify, Gemini) entran por interfaces, para
// poder probar todo el flujo con `node --test` sin red ni node_modules.
//
// Flujo de una corrida (un webhook de Apify):
//   1. Se consulta la corrida en la API de Apify (estado autoritativo) y se
//      RECHAZA si no pertenece a la Task autorizada — antes de escribir nada.
//   2. beginRun: idempotencia por apify_run_id (webhooks repetidos).
//   3. Se lee el input real de la corrida (ventana onlyPostsNewerThan,
//      resultsLimit, grupos) y se vincula con su solicitud manual o de
//      recuperación, si la hay.
//   4. Ingesta atómica del dataset completo en fb_scraped_posts: aquí se
//      deduplica, ANTES de Gemini.
//   5. Checkpoint efectivo por grupo (covered_until): solo avanza si la
//      corrida terminó en SUCCEEDED, no llegó a resultsLimit y su ventana se
//      solapa con el checkpoint. Si hay hueco o tope → needs_recovery.
//   6. Recuperación automática con límites de costo (opcional por config).
//   7. Clasificación con lock: drena la cola (incluido el rezago) dentro del
//      presupuesto de tiempo. Lo que no alcanza queda pendiente.
//   8. Recupera corridas interrumpidas (status 'running' abandonado).
import { createHash } from 'node:crypto'
import type { ApifyPost, Decision, PostContext, PostOutcome } from '../apify-processing'
import { CLASSIFIER_VERSION, normalizeText } from './post-content.ts'

export { normalizeText }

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
  dedup_key: string
  raw: ScrapedPost
  content_hash: string
  fingerprint: string | null
  is_update: boolean
  target_table: 'properties' | 'demands' | null
  target_id: string | null
  attempts: number
  group_key: string | null
  import_batch_id: string | null
  /** Decisión anterior, si se está volviendo a evaluar. */
  decision?: StoredDecision | null
  rescued_images?: string[] | null
}

/** Se guarda en fb_scraped_posts.decision. `version`: reglas y prompt con los que se decidió. */
export type StoredDecision = Partial<Decision> & { version?: number; recovered?: boolean; forced?: boolean }

export type CompletionResult =
  | 'saved'
  | 'updated'
  | 'ignored'
  | 'duplicate'
  | 'needs_manual_review'
  | 'deferred'
  | 'retry'
  /** Gemini sin capacidad: vuelve a la cola sin gastar un intento. */
  | 'saturated'

export interface Completion {
  id: string
  claimed_hash: string
  result: CompletionResult
  error?: string
  retry_in_seconds?: number
  duplicate_of?: string
  target_table?: 'properties' | 'demands'
  target_id?: string
  decision?: StoredDecision
  rescued_images?: string[]
}

export interface GroupProgress {
  group_key: string
  group_url: string | null
  group_title: string | null
  newest_post_at: string | null
  newest_post_id: string | null
  /** Inicio de la ventana de la corrida (null = sin límite). */
  covered_from: string | null
  /** Inicio de la corrida. */
  covered_to: string
  /** La corrida llegó a resultsLimit: la ventana NO quedó completa. */
  truncated: boolean
  is_recovery: boolean
}

export interface RunInput {
  startUrls: string[]
  onlyPostsNewerThan: string | null
  resultsLimit: number | null
}

export interface RecoveryCandidate {
  group_key: string
  group_url: string | null
  recovery_from: string | null
  recovery_attempts: number
}

export type RunKind = 'scheduled' | 'manual' | 'recovery'

export interface RunStats {
  status: 'succeeded' | 'partial' | 'failed' | 'skipped'
  run_kind: RunKind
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
  posts_claimed: number
  posts_processed: number
  posts_deferred: number
  processing_ms: number
  truncated_groups: number
  recovery_launched: number
  backlog_pending: number | null
  checkpoint_advanced: boolean
  processing_skipped_reason: string | null
  alerts: string[]
  error_messages: string[]
  duration_ms: number
  /** Qué trajo la corrida por grupo (historial individual). */
  group_stats: GroupRunStats[]
}

export interface GroupRunStats {
  group_key: string
  extracted: number
  new: number
  updated: number
  truncated: boolean
}

export interface SyncStore {
  beginRun(apifyRunId: string, eventType: string | null): Promise<{ runId: string; proceed: boolean; reason: string }>
  resolveImportRequest(
    apifyRunId: string,
    runStartedAt: string,
    newerThan: string | null,
    groupUrls: string[],
  ): Promise<{ id: string; kind: RunKind; groupKey: string | null } | null>
  completeImportRequest(id: string): Promise<void>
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
  backlog(): Promise<{ count: number; oldestAt: string | null }>
  finishRun(runId: string, stats: RunStats): Promise<void>
  // Recuperación
  listRecoveryCandidates(): Promise<RecoveryCandidate[]>
  recoveryUsage(sinceIso: string): Promise<{ launchedSince: number; active: number }>
  createLaunchRequest(kind: 'manual' | 'recovery', groupKey: string | null, input: Record<string, unknown>): Promise<string>
  linkLaunchRequest(id: string, apifyRunId: string): Promise<void>
  failLaunchRequest(id: string): Promise<void>
  blockRecovery(groupKey: string): Promise<void>
  /** Corridas que quedaron 'running' (función interrumpida). */
  findStaleRuns(olderThanMinutes: number, limit: number): Promise<string[]>
}

export interface ApifyRunInfo {
  id: string
  status: string
  actorTaskId: string | null
  defaultDatasetId: string | null
  startedAt: string | null
  /** Se detuvo por su tope de costo: puede haber publicaciones que no trajo. */
  chargeLimitReached?: boolean
}

export interface ApifySource {
  getRun(runId: string): Promise<ApifyRunInfo>
  getDatasetItems(datasetId: string): Promise<ScrapedPost[]>
  getRunInput(runId: string): Promise<RunInput>
  /**
   * Lanza la Task con un input que sobreescribe el configurado. `unknown`: Apify
   * no contestó y no se sabe si arrancó. Nunca se reintenta: se pagaría dos veces.
   */
  launchRun(input: Record<string, unknown>, requestId: string): Promise<{ id: string } | { unknown: true }>
}

export type ProcessOutcome = PostOutcome

export interface PostProcessor {
  process(
    posts: ScrapedPost[],
    updateTargets: Map<ScrapedPost, { table: 'properties' | 'demands'; id: string }>,
    batchIds: Map<ScrapedPost, string>,
    deadlineMs: number,
    sourceKeys: Map<ScrapedPost, string>,
    contexts: Map<ScrapedPost, PostContext>,
  ): Promise<{ outcomes: Map<ScrapedPost, ProcessOutcome>; geminiRequests: number }>
}

export interface RecoveryConfig {
  /** false → solo se detectan y reportan huecos; no se lanzan corridas. */
  enabled: boolean
  maxRunsPerDay: number
  maxConcurrent: number
  baseResultsLimit: number
  maxResultsLimit: number
  /** Intentos truncados antes de bloquear el grupo (decisión manual). */
  maxAttempts: number
  /** Huecos más antiguos que esto no se recuperan automáticamente. */
  maxLookbackHours: number
  /** Solapamiento extra hacia atrás desde el checkpoint. */
  marginMinutes: number
}

export interface SyncConfig {
  /** ID real de la Task autorizada (obligatorio). */
  expectedTaskId: string
  processingDeadlineMs: number
  claimLimit: number
  lockTtlSeconds: number
  staleClaimSeconds: number
  maxAttempts: number
  ingestChunkSize: number
  /** Cómo aplica el actor resultsLimit: por URL de grupo o total. */
  resultsLimitScope: 'per_url' | 'total'
  recovery: RecoveryConfig
  backlogAlertThreshold: number
  oldestPendingAlertMinutes: number
  staleRunMinutes: number
  /** Internos */
  skipProcessing?: boolean
  recoverStaleRuns?: boolean
}

export const DEFAULT_RECOVERY_CONFIG: RecoveryConfig = {
  enabled: false,
  maxRunsPerDay: 8,
  maxConcurrent: 2,
  baseResultsLimit: 60,
  maxResultsLimit: 240,
  maxAttempts: 3,
  maxLookbackHours: 48,
  marginMinutes: 10,
}

export const DEFAULT_SYNC_CONFIG: Omit<SyncConfig, 'processingDeadlineMs' | 'expectedTaskId'> = {
  claimLimit: 20,
  lockTtlSeconds: 90, // > maxDuration (60 s): una función muerta libera el lock sola
  staleClaimSeconds: 180,
  maxAttempts: 5,
  ingestChunkSize: 250,
  // Conservador: la documentación pública del actor no aclara si el límite
  // es por grupo o total. Con 'total', una corrida que llega al tope marca
  // todos sus grupos como incompletos.
  resultsLimitScope: 'per_url',
  recovery: DEFAULT_RECOVERY_CONFIG,
  backlogAlertThreshold: 100,
  oldestPendingAlertMinutes: 120,
  staleRunMinutes: 10,
  recoverStaleRuns: true,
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

export function getAuthorId(post: ScrapedPost): string | null {
  if (post.user && typeof post.user === 'object' && typeof post.user.id === 'string') return post.user.id
  return null
}

/**
 * Huella del ANUNCIO (no del post): mismo autor + mismo texto normalizado.
 * Una compartida sin comentario se identifica por la publicación original.
 * Sirve para detectar el mismo anuncio publicado en varios grupos. Es
 * coincidencia EXACTA tras normalizar — textos "parecidos" de anuncios
 * distintos nunca colisionan. Textos cortos sin autor no generan huella
 * (demasiado genéricos: "busco casa en renta").
 */
export function computeFingerprint(post: ScrapedPost): string | null {
  const norm = normalizeText(post.text)
  if (!norm && post.sharedPost?.url) return sha256(`s:${post.sharedPost.url.split('?')[0]}`)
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
    // Lo compartido solo cuenta si no hay texto propio: agregarlo siempre cambiaría el
    // hash de todo lo ya procesado y lo mandaría otra vez a la IA.
    JSON.stringify([normalizeText(post.text) || normalizeText(post.sharedPost?.text), normalizeText(post.title), normalizeText(post.price), photoKey]),
  )
}

/** Alcance de resultsLimit. El actor lo aplica POR GRUPO (verificado con una corrida de prueba); 'total' solo si se pide. */
export function parseResultsLimitScope(value: string | undefined | null): 'per_url' | 'total' {
  return value === 'total' ? 'total' : 'per_url'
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
// Ventana de la corrida y cobertura por grupo
// ------------------------------------------------------------------

const RELATIVE_UNITS_MS: Record<string, number> = {
  minute: 60_000,
  hour: 3_600_000,
  day: 86_400_000,
  week: 7 * 86_400_000,
  month: 30 * 86_400_000,
  year: 365 * 86_400_000,
}

/**
 * Inicio de la ventana de onlyPostsNewerThan. null = sin límite;
 * undefined = valor no reconocido (se trata como cobertura desconocida).
 * Fechas sin zona se interpretan en UTC, como hace el actor.
 */
export function parseNewerThan(value: string | null | undefined, runStartedAt: string): string | null | undefined {
  if (value == null || value.trim() === '') return null
  const v = value.trim()
  const rel = v.match(/^(\d+)\s*(minute|hour|day|week|month|year)s?$/i)
  if (rel) {
    const unit = RELATIVE_UNITS_MS[rel[2].toLowerCase()]
    return new Date(Date.parse(runStartedAt) - Number(rel[1]) * unit).toISOString()
  }
  const iso = /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(v) ? `${v}Z` : v
  const t = Date.parse(iso)
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined
}

export function computeGroupProgress(
  rows: IngestRow[],
  input: RunInput,
  runStartedAt: string,
  isRecovery: boolean,
  scope: 'per_url' | 'total',
): GroupProgress[] {
  const windowStart = parseNewerThan(input.onlyPostsNewerThan, runStartedAt)
  const groups = new Map<string, GroupProgress & { count: number }>()
  const blank = (key: string, url: string | null) => ({
    group_key: key,
    group_url: url,
    group_title: null,
    newest_post_at: null,
    newest_post_id: null,
    covered_from: windowStart ?? null,
    covered_to: runStartedAt,
    truncated: windowStart === undefined, // input no reconocido → no se da por cubierto
    is_recovery: isRecovery,
    count: 0,
  })
  for (const url of input.startUrls) {
    const key = groupKeyFromUrl(url)
    if (key && !groups.has(key)) groups.set(key, blank(key, url))
  }
  for (const row of rows) {
    const g = groups.get(row.group_key) ?? blank(row.group_key, row.raw.facebookUrl || row.raw.inputUrl || null)
    g.count++
    g.group_title = g.group_title || row.raw.groupTitle || null
    if (row.posted_at && (!g.newest_post_at || row.posted_at > g.newest_post_at)) {
      g.newest_post_at = row.posted_at
      g.newest_post_id = row.fb_post_id
    }
    groups.set(row.group_key, g)
  }
  const limit = input.resultsLimit
  if (limit && limit > 0) {
    const total = rows.length
    for (const g of groups.values()) {
      if (scope === 'per_url' ? g.count >= limit : total >= limit) g.truncated = true
    }
  }
  return [...groups.values()].map(({ count: _count, ...g }) => g)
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
  /** La corrida no pertenece a la Task autorizada. */
  rejected: boolean
  reason: string
  /** true → responder 5xx para que Apify reenvíe el webhook. */
  retryable: boolean
}

function emptyStats(): RunStats {
  return {
    status: 'succeeded',
    run_kind: 'scheduled',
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
    posts_claimed: 0,
    posts_processed: 0,
    posts_deferred: 0,
    processing_ms: 0,
    truncated_groups: 0,
    recovery_launched: 0,
    backlog_pending: null,
    checkpoint_advanced: false,
    processing_skipped_reason: null,
    alerts: [],
    error_messages: [],
    duration_ms: 0,
    group_stats: [],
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
  const done = (extra: Partial<SyncResult>): SyncResult => ({
    ...stats,
    runId: null,
    skipped: false,
    rejected: false,
    reason: '',
    retryable: false,
    ...extra,
  })

  if (!config.expectedTaskId) {
    // Sin Task autorizada configurada no se procesa nada (fail-closed).
    return done({ status: 'skipped', skipped: true, rejected: true, reason: 'missing_task_id' })
  }

  // 1. Pertenencia a la Task ANTES de escribir nada: un id de corrida ajeno
  // (o inventado) no deja rastro en el historial ni consume la cola.
  let run: ApifyRunInfo
  try {
    run = await withRetry(() => apify.getRun(input.apifyRunId))
  } catch (err) {
    return done({
      status: 'failed',
      reason: 'apify_unavailable',
      retryable: !(err instanceof NonRetryableError),
      error_messages: [errorMessage(err)],
    })
  }
  if (!run.actorTaskId || run.actorTaskId !== config.expectedTaskId) {
    return done({ status: 'skipped', skipped: true, rejected: true, reason: 'foreign_task', apify_status: run.status })
  }

  const begin = await withRetry(() => store.beginRun(input.apifyRunId, input.eventType))
  if (!begin.proceed) {
    return done({ status: 'skipped', runId: begin.runId, skipped: true, reason: begin.reason })
  }
  const runId = begin.runId
  let retryable = false
  let importRequestId: string | null = null

  // ---- Extracción + ingesta + checkpoint ----
  try {
    stats.apify_status = run.status
    if (!TERMINAL_STATES.has(run.status)) {
      retryable = true
      throw new Error(`La corrida de Apify aún no termina (estado ${run.status})`)
    }
    const runStartedAt = run.startedAt ?? new Date(startedAt).toISOString()

    const runInput = await withRetry(() => apify.getRunInput(input.apifyRunId))
    const request = await withRetry(() =>
      store.resolveImportRequest(input.apifyRunId, runStartedAt, runInput.onlyPostsNewerThan, runInput.startUrls),
    )
    importRequestId = request?.id ?? null
    stats.run_kind = request?.kind ?? 'scheduled'

    const items = run.defaultDatasetId
      ? await withRetry(() => apify.getDatasetItems(run.defaultDatasetId as string))
      : []
    stats.posts_extracted = items.length

    // Nada se descarta por fecha: todo lo extraído (ya pagado en Apify) entra
    // a la cola deduplicada. Una extracción manual solo etiqueta su lote.
    const batchId = request?.kind === 'manual' ? request.id : null
    const rows = items.map((p) => toIngestRow(p, batchId))
    const actions = new Map<string, IngestAction>()
    for (const part of chunk(rows, config.ingestChunkSize)) {
      const results = await withRetry(() => store.ingest(runId, part))
      for (const r of results) {
        actions.set(r.dedup_key, r.action)
        if (r.action === 'new') stats.posts_new++
        else if (r.action === 'updated') stats.posts_updated++
        else stats.posts_duplicate++
      }
    }
    // Repetidos dentro del mismo dataset colapsan en la ingesta.
    stats.posts_duplicate += Math.max(rows.length - (stats.posts_new + stats.posts_updated + stats.posts_duplicate), 0)

    const groups = computeGroupProgress(rows, runInput, runStartedAt, request?.kind === 'recovery', config.resultsLimitScope)
    // Detenida por costo aunque diga SUCCEEDED: no se puede dar nada por cubierto.
    if (run.chargeLimitReached) for (const g of groups) g.truncated = true
    stats.groups_processed = groups.length
    stats.group_stats = groups.map((g) => {
      const own = rows.filter((r) => r.group_key === g.group_key)
      const count = (action: IngestAction) => new Set(own.filter((r) => actions.get(r.dedup_key) === action).map((r) => r.dedup_key)).size
      return { group_key: g.group_key, extracted: own.length, new: count('new'), updated: count('updated'), truncated: g.truncated }
    })
    stats.truncated_groups = groups.filter((g) => g.truncated).length

    if (run.status === TERMINAL_OK) {
      await withRetry(() => store.advanceCheckpoints(runId, groups))
      stats.checkpoint_advanced = stats.truncated_groups === 0
      if (stats.truncated_groups > 0) {
        stats.alerts.push(`${stats.truncated_groups} grupo(s) llegaron a resultsLimit: checkpoint sin avanzar, requieren recuperación`)
      }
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

  if (importRequestId && stats.status !== 'failed') {
    await store.completeImportRequest(importRequestId).catch(() => undefined)
  }

  // ---- Recuperación de huecos (con límites de costo) ----
  if (stats.status !== 'failed') {
    await planRecoveries(deps, config, stats).catch((err) => {
      stats.alerts.push(`Planificación de recuperación falló: ${errorMessage(err)}`)
    })
  }

  // ---- Clasificación (también drena el rezago de corridas anteriores) ----
  if (stats.status !== 'failed' && !config.skipProcessing) {
    await processQueue(deps, config, stats).catch((err) => {
      stats.error_messages.push(`Procesamiento: ${errorMessage(err)}`)
    })
  }

  // ---- Corridas interrumpidas ----
  if (config.recoverStaleRuns !== false && !config.skipProcessing) {
    await recoverStaleRuns(deps, config, stats).catch(() => undefined)
  }

  await addBacklogAlerts(store, config, stats, now)
  stats.duration_ms = now() - startedAt
  await withRetry(() => store.finishRun(runId, stats)).catch((err) => {
    console.error('No se pudo cerrar el registro de la corrida:', errorMessage(err))
  })

  return done({ runId, reason: begin.reason, retryable: stats.status === 'failed' && retryable })
}

async function addBacklogAlerts(store: SyncStore, config: SyncConfig, stats: RunStats, now: () => number) {
  const backlog = await store.backlog().catch(() => null)
  if (!backlog) return
  stats.backlog_pending = backlog.count
  if (backlog.count > config.backlogAlertThreshold) {
    stats.alerts.push(`Cola con ${backlog.count} pendientes (umbral ${config.backlogAlertThreshold}): Gemini no da abasto`)
  }
  if (backlog.oldestAt) {
    const ageMin = Math.round((now() - Date.parse(backlog.oldestAt)) / 60_000)
    if (ageMin > config.oldestPendingAlertMinutes) {
      stats.alerts.push(`El pendiente más antiguo tiene ${ageMin} min (umbral ${config.oldestPendingAlertMinutes})`)
    }
  }
}

function isoNoMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19)
}

/**
 * Lanza corridas de recuperación para grupos con hueco o tope. Límites:
 * corridas por día, simultáneas, resultsLimit creciente con tope, intentos
 * máximos y antigüedad máxima del hueco. Al exceder un límite el grupo se
 * bloquea o se reporta: nunca se gasta sin control.
 */
async function planRecoveries(deps: SyncDeps, config: SyncConfig, stats: RunStats): Promise<void> {
  const { store, apify } = deps
  const now = (deps.now ?? Date.now)()
  const rc = config.recovery
  const candidates = await store.listRecoveryCandidates()
  if (candidates.length === 0) return
  if (!rc.enabled) {
    stats.alerts.push(`${candidates.length} grupo(s) con hueco pendiente; recuperación automática desactivada`)
    return
  }
  const usage = await store.recoveryUsage(new Date(now - 86_400_000).toISOString())
  let slots = Math.min(rc.maxConcurrent - usage.active, rc.maxRunsPerDay - usage.launchedSince)
  if (slots <= 0) {
    stats.alerts.push(`Límite de recuperaciones alcanzado (${usage.launchedSince}/${rc.maxRunsPerDay} hoy, ${usage.active} activas)`)
    return
  }
  const floor = now - rc.maxLookbackHours * 3_600_000
  for (const c of candidates) {
    if (slots <= 0) break
    if (!c.group_url) continue
    if (c.recovery_attempts >= rc.maxAttempts) {
      await store.blockRecovery(c.group_key)
      stats.alerts.push(`${c.group_key}: ${c.recovery_attempts} recuperaciones truncadas; bloqueado (revisar manualmente)`)
      continue
    }
    const fromMs = c.recovery_from ? Date.parse(c.recovery_from) - rc.marginMinutes * 60_000 : NaN
    if (!Number.isFinite(fromMs) || fromMs < floor) {
      await store.blockRecovery(c.group_key)
      stats.alerts.push(`${c.group_key}: hueco mayor a ${rc.maxLookbackHours} h; bloqueado (extracción manual con "Desde")`)
      continue
    }
    const runInput = {
      startUrls: [{ url: c.group_url }],
      onlyPostsNewerThan: isoNoMs(fromMs),
      resultsLimit: Math.min(rc.baseResultsLimit * 2 ** c.recovery_attempts, rc.maxResultsLimit),
      viewOption: 'CHRONOLOGICAL',
    }
    const requestId = await store.createLaunchRequest('recovery', c.group_key, runInput)
    try {
      const launched = await apify.launchRun(runInput, requestId)
      if ('id' in launched) await store.linkLaunchRequest(requestId, launched.id)
      else stats.alerts.push(`${c.group_key}: Apify no contestó al lanzar la recuperación; no se repite hasta saber si arrancó`)
      stats.recovery_launched++
      slots--
    } catch (err) {
      await store.failLaunchRequest(requestId).catch(() => undefined)
      stats.alerts.push(`${c.group_key}: no se pudo lanzar la recuperación (${errorMessage(err)})`)
    }
  }
}

async function recoverStaleRuns(deps: SyncDeps, config: SyncConfig, stats: RunStats): Promise<void> {
  const now = deps.now ?? Date.now
  if (now() > config.processingDeadlineMs - 10_000) return
  const stale = await deps.store.findStaleRuns(config.staleRunMinutes, 1)
  for (const apifyRunId of stale) {
    const res = await runIncrementalSync(
      deps,
      { apifyRunId, eventType: 'RECOVERY.STALE_RUN' },
      { ...config, skipProcessing: true, recoverStaleRuns: false },
    )
    stats.alerts.push(`Corrida interrumpida ${apifyRunId} recuperada (${res.status}, ${res.posts_new} nuevas)`)
  }
}

/**
 * Solo procesa la cola (sin extraer). Lo usa el botón "Procesar pendientes"
 * del panel para drenar el rezago sin gastar resultados de Apify; también
 * recupera corridas interrumpidas.
 */
export async function drainQueue(deps: SyncDeps, config: SyncConfig): Promise<RunStats> {
  const stats = emptyStats()
  await processQueue(deps, config, stats)
  if (config.recoverStaleRuns !== false && config.expectedTaskId) {
    await recoverStaleRuns(deps, config, stats).catch(() => undefined)
  }
  await addBacklogAlerts(deps.store, config, stats, deps.now ?? Date.now)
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
  const t0 = now()
  try {
    const claimed = await withRetry(() => store.claim(holder, config.claimLimit, config.staleClaimSeconds))
    stats.posts_claimed = claimed.length
    if (claimed.length === 0) return
    const completions: Completion[] = []
    const complete = (c: Completion) => completions.push(c)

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
    const sourceKeys = new Map<ScrapedPost, string>()
    const contexts = new Map<ScrapedPost, PostContext>()
    const seenFingerprints = new Map<string, string>()

    for (const c of claimed) {
      if (!c.is_update && c.fingerprint) {
        const prior = matches.get(c.fingerprint)
        if (prior) {
          complete({ id: c.id, claimed_hash: c.content_hash, result: 'duplicate', duplicate_of: prior, decision: { by: 'regla', reason: 'repetida', detail: 'mismo autor y texto', version: CLASSIFIER_VERSION } })
          stats.posts_duplicate++
          continue
        }
        if (seenFingerprints.has(c.fingerprint)) {
          // Mismo anuncio en este mismo lote: se pospone (sin gastar intento)
          // hasta que el primero quede resuelto. Si el primero fallara, este
          // se clasifica por sí mismo — nunca se pierde por ser "copia".
          complete({ id: c.id, claimed_hash: c.content_hash, result: 'deferred' })
          continue
        }
        seenFingerprints.set(c.fingerprint, c.id)
      }
      if (c.is_update && c.target_table && c.target_id) {
        const state = targetStates.get(c.target_id)
        if (state === 'approved') {
          // Ya publicado por el operador: no se sobrescribe automáticamente.
          complete({ id: c.id, claimed_hash: c.content_hash, result: 'needs_manual_review', decision: { by: 'regla', reason: 'ya_publicada', property_id: c.target_id, version: CLASSIFIER_VERSION } })
          continue
        }
        if (state === 'review') targetsForProcessor.set(c.raw, { table: c.target_table, id: c.target_id })
        // state undefined → el registro destino se borró: se trata como nuevo.
      }
      toProcess.push(c.raw)
      byPost.set(c.raw, c)
      sourceKeys.set(c.raw, c.dedup_key)
      if (c.decision?.recovered || c.decision?.forced || c.rescued_images?.length) {
        contexts.set(c.raw, { recovered: c.decision?.recovered, forced: c.decision?.forced, images: c.rescued_images ?? undefined })
      }
      if (c.import_batch_id) batchIds.set(c.raw, c.import_batch_id)
    }

    if (toProcess.length > 0) {
      const { outcomes, geminiRequests } = await processor.process(
        toProcess,
        targetsForProcessor,
        batchIds,
        config.processingDeadlineMs,
        sourceKeys,
        contexts,
      )
      stats.gemini_requests += geminiRequests
      for (const post of toProcess) {
        const c = byPost.get(post) as ClaimedPost
        const o = outcomes.get(post) ?? { status: 'deferred' as const }
        const base = {
          id: c.id,
          claimed_hash: c.content_hash,
          ...('decision' in o && o.decision ? { decision: { ...o.decision, version: CLASSIFIER_VERSION, ...(c.decision?.recovered ? { recovered: true } : {}) } } : {}),
        }
        // Sus fotos apartadas ya se borraron.
        const forget = c.rescued_images?.length ? { rescued_images: [] } : {}
        switch (o.status) {
          case 'saved':
            stats.posts_saved++
            complete({ ...base, result: 'saved', target_table: o.table, target_id: o.id ?? undefined })
            break
          case 'updated':
            complete({ ...base, result: 'updated', target_table: o.table, target_id: o.id })
            break
          case 'duplicate':
            stats.posts_duplicate++
            complete({ ...base, result: 'duplicate', ...forget })
            break
          case 'ignored':
            stats.posts_discarded++
            complete({ ...base, result: 'ignored', ...forget })
            break
          case 'review':
            complete({ ...base, result: 'needs_manual_review', rescued_images: o.images })
            break
          case 'saturated':
            if (!stats.error_messages.includes(o.error)) stats.error_messages.push(o.error)
            complete({ ...base, result: 'saturated', error: o.error, retry_in_seconds: o.retryInSeconds, ...(o.images ? { rescued_images: o.images } : {}) })
            break
          case 'stale_target':
            complete({ ...base, result: 'needs_manual_review' })
            break
          case 'deferred':
            complete({ ...base, result: 'deferred' })
            break
          case 'error':
            stats.posts_failed++
            stats.error_messages.push(o.error.slice(0, 200))
            complete({ ...base, result: 'retry', error: o.error, retry_in_seconds: backoffSeconds(c.attempts) })
            break
        }
      }
    }

    stats.posts_deferred = completions.filter((c) => c.result === 'deferred' || c.result === 'saturated').length
    stats.posts_processed = completions.filter((c) => !['deferred', 'retry', 'saturated'].includes(c.result)).length
    await withRetry(() => store.complete(holder, completions, config.maxAttempts))
  } finally {
    stats.processing_ms = now() - t0
    await store.releaseLock(PROCESSING_LOCK, holder).catch(() => undefined)
  }
}
