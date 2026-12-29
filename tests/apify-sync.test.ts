// Pruebas del motor incremental (sin red ni node_modules).
// Ejecutar: pnpm test   (node --test, Node >= 22.18 con type stripping)
// El store en memoria replica la semántica de las funciones SQL de
// supabase/migrations/20261128000000_apify_incremental_sync.sql, que a su
// vez se prueban contra Postgres real en tests/sql/run_sql_tests.sh.
import { test } from 'node:test'
import type { PostContext } from '../lib/apify-processing.ts'
import assert from 'node:assert/strict'
import {
  DEFAULT_RECOVERY_CONFIG,
  DEFAULT_SYNC_CONFIG,
  canonicalizeFacebookUrl,
  computeContentHash,
  computeFingerprint,
  drainQueue,
  extractFacebookPostId,
  parseNewerThan,
  parseResultsLimitScope,
  runIncrementalSync,
  toIngestRow,
  type ApifyRunInfo,
  type ApifySource,
  type ClaimedPost,
  type Completion,
  type GroupProgress,
  type IngestRow,
  type PostProcessor,
  type ProcessOutcome,
  type RecoveryCandidate,
  type RunInput,
  type RunStats,
  type ScrapedPost,
  type SyncConfig,
  type SyncStore,
} from '../lib/apify-sync/core.ts'

const tick = () => new Promise((r) => setImmediate(r))
const MIN = 60_000
const TOL = 2 * MIN

// ------------------------------------------------------------------
// Store en memoria (mismas reglas que el SQL)
// ------------------------------------------------------------------
interface Row extends IngestRow {
  id: string
  status: string
  is_update: boolean
  attempts: number
  next_attempt_at: number | null
  claimed_by: string | null
  claimed_at: number | null
  target_table: 'properties' | 'demands' | null
  target_id: string | null
  duplicate_of: string | null
  first_seen_at: number
}
interface Checkpoint extends GroupProgress {
  status: string
  errors: number
  last_success: number | null
  covered_until: string | null
  needs_recovery: boolean
  recovery_from: string | null
  recovery_attempts: number
  recovery_blocked: boolean
}
interface ImportReq {
  id: string
  kind: 'manual' | 'recovery'
  status: string
  group_key: string | null
  input: Record<string, unknown>
  apify_run_id: string | null
  created: number
  completed: boolean
}

class MemoryStore implements SyncStore {
  runs = new Map<string, { id: string; status: string; started: number; deliveries: number; stats?: RunStats }>()
  posts = new Map<string, Row>()
  checkpoints = new Map<string, Checkpoint>()
  requests: ImportReq[] = []
  lock: { holder: string; expires: number } | null = null
  targets = new Map<string, 'review' | 'approved'>()
  failures: Partial<Record<keyof SyncStore, number>> = {}
  onComplete?: () => void
  seq = 0

  private async maybeFail(op: keyof SyncStore) {
    await tick()
    const left = this.failures[op] ?? 0
    if (left > 0) {
      this.failures[op] = left - 1
      throw new Error(`Supabase no disponible (${op})`)
    }
  }

  async beginRun(apifyRunId: string) {
    await this.maybeFail('beginRun')
    const r = this.runs.get(apifyRunId)
    if (!r) {
      const id = `run-${++this.seq}`
      this.runs.set(apifyRunId, { id, status: 'running', started: Date.now(), deliveries: 1 })
      return { runId: id, proceed: true, reason: 'new' }
    }
    r.deliveries++
    if (r.status === 'succeeded' || r.status === 'skipped') return { runId: r.id, proceed: false, reason: 'already_processed' }
    if (r.status === 'running' && Date.now() - r.started < 3 * MIN) return { runId: r.id, proceed: false, reason: 'in_progress' }
    r.status = 'running'
    r.started = Date.now()
    return { runId: r.id, proceed: true, reason: 'retry' }
  }
  async resolveImportRequest(apifyRunId: string, startedAt: string, newerThan: string | null, urls: string[]) {
    await this.maybeFail('resolveImportRequest')
    let r = this.requests.find((q) => q.apify_run_id === apifyRunId)
    if (!r) {
      const t = Date.parse(startedAt)
      r = this.requests.find(
        (q) =>
          q.status === 'launching' && !q.apify_run_id &&
          q.created >= t - 3 * MIN && q.created <= t + 30_000 &&
          ((q.input.onlyPostsNewerThan as string | undefined) ?? null) === newerThan &&
          (q.kind === 'manual' || urls.includes(((q.input.startUrls as Array<{ url: string }>) ?? [])[0]?.url)),
      )
      if (r) Object.assign(r, { apify_run_id: apifyRunId, status: 'linked' })
    }
    return r ? { id: r.id, kind: r.kind, groupKey: r.group_key } : null
  }
  async completeImportRequest(id: string) {
    const r = this.requests.find((q) => q.id === id)
    if (r) r.completed = true
  }
  async ingest(_runId: string, rows: IngestRow[]) {
    await this.maybeFail('ingest')
    const out: Array<{ dedup_key: string; action: 'new' | 'updated' | 'unchanged' }> = []
    const seen = new Set<string>()
    for (const row of rows) {
      const existing =
        [...this.posts.values()].find((p) => row.fb_post_id && p.fb_post_id === row.fb_post_id) ??
        [...this.posts.values()].find((p) => row.canonical_url && p.canonical_url === row.canonical_url)
      const key = existing?.dedup_key ?? row.dedup_key
      if (seen.has(key)) continue
      seen.add(key)
      const cur = this.posts.get(key)
      if (!cur) {
        this.posts.set(key, {
          ...row, dedup_key: key, id: `p-${++this.seq}`, status: 'pending', is_update: false, attempts: 0,
          next_attempt_at: null, claimed_by: null, claimed_at: null, target_table: null, target_id: null,
          duplicate_of: null, first_seen_at: Date.now(),
        })
        out.push({ dedup_key: key, action: 'new' })
      } else if (cur.content_hash !== row.content_hash) {
        Object.assign(cur, {
          raw: row.raw, fingerprint: row.fingerprint, content_hash: row.content_hash,
          is_update: cur.target_id != null, status: cur.status === 'processing' ? 'processing' : 'pending',
          attempts: 0, next_attempt_at: null,
        })
        out.push({ dedup_key: key, action: 'updated' })
      } else out.push({ dedup_key: key, action: 'unchanged' })
    }
    return out
  }
  async advanceCheckpoints(_runId: string, groups: GroupProgress[]) {
    await this.maybeFail('advanceCheckpoints')
    for (const g of groups) {
      let c = this.checkpoints.get(g.group_key)
      if (!c) {
        c = { ...g, newest_post_at: null, newest_post_id: null, status: 'ok', errors: 0, last_success: null,
          covered_until: null, needs_recovery: false, recovery_from: null, recovery_attempts: 0, recovery_blocked: false }
        this.checkpoints.set(g.group_key, c)
      }
      if (g.newest_post_at && (!c.newest_post_at || g.newest_post_at > c.newest_post_at)) {
        c.newest_post_at = g.newest_post_at
        c.newest_post_id = g.newest_post_id
      }
      c.group_url = g.group_url ?? c.group_url
      Object.assign(c, { status: 'ok', errors: 0, last_success: Date.now() })
      const base = c.covered_until ?? c.recovery_from
      const overlap = !base || !g.covered_from || Date.parse(g.covered_from) <= Date.parse(base) + TOL
      if (g.truncated) {
        c.recovery_from = c.covered_until ?? c.recovery_from ?? g.covered_from
        c.needs_recovery = true
        if (g.is_recovery) c.recovery_attempts++
      } else if (overlap) {
        c.covered_until = !c.covered_until || g.covered_to > c.covered_until ? g.covered_to : c.covered_until
        Object.assign(c, { needs_recovery: false, recovery_from: null, recovery_attempts: 0, recovery_blocked: false })
      } else {
        c.recovery_from = c.recovery_from ?? c.covered_until
        c.needs_recovery = true
      }
    }
  }
  async failCheckpoints(_runId: string, keys: string[] | null) {
    await this.maybeFail('failCheckpoints')
    for (const k of keys ?? [...this.checkpoints.keys()]) {
      const c = this.checkpoints.get(k) ?? ({
        group_key: k, group_url: null, group_title: null, newest_post_at: null, newest_post_id: null,
        covered_from: null, covered_to: '', truncated: false, is_recovery: false, status: 'pending', errors: 0,
        last_success: null, covered_until: null, needs_recovery: false, recovery_from: null, recovery_attempts: 0,
        recovery_blocked: false,
      } as Checkpoint)
      c.status = 'error'
      c.errors++
      this.checkpoints.set(k, c)
    }
  }
  async acquireLock(_name: string, holder: string, ttl: number) {
    await this.maybeFail('acquireLock')
    if (this.lock && this.lock.expires > Date.now() && this.lock.holder !== holder) return false
    this.lock = { holder, expires: Date.now() + ttl * 1000 }
    return true
  }
  async releaseLock(_name: string, holder: string) {
    await tick()
    if (this.lock?.holder === holder) this.lock = null
  }
  async claim(holder: string, limit: number, stale: number) {
    await this.maybeFail('claim')
    const now = Date.now()
    const rows = [...this.posts.values()]
      .filter(
        (p) =>
          (p.status === 'pending' && (p.next_attempt_at == null || p.next_attempt_at <= now)) ||
          (p.status === 'processing' && (p.claimed_at ?? 0) < now - stale * 1000),
      )
      .sort((a, b) => (b.posted_at ?? '').localeCompare(a.posted_at ?? ''))
      .slice(0, limit)
    for (const r of rows) Object.assign(r, { status: 'processing', claimed_by: holder, claimed_at: now })
    return rows.map(
      (r): ClaimedPost => ({
        id: r.id, dedup_key: r.dedup_key, raw: r.raw, content_hash: r.content_hash, fingerprint: r.fingerprint,
        is_update: r.is_update, target_table: r.target_table, target_id: r.target_id, attempts: r.attempts,
        group_key: r.group_key, import_batch_id: r.import_batch_id,
      }),
    )
  }
  async complete(holder: string, results: Completion[], maxAttempts: number) {
    this.onComplete?.()
    await this.maybeFail('complete')
    for (const res of results) {
      const r = [...this.posts.values()].find((p) => p.id === res.id)
      if (!r || r.claimed_by !== holder) continue
      const same = r.content_hash === res.claimed_hash
      if (!same) {
        r.status = 'pending'
        r.is_update = (res.target_id ?? r.target_id) != null
      } else if (res.result === 'deferred') r.status = 'pending'
      else if (res.result === 'saturated') {
        r.status = 'pending'
        r.next_attempt_at = Date.now() + (res.retry_in_seconds ?? 60) * 1000
      }
      else if (res.result === 'retry') {
        r.attempts++
        r.status = r.attempts >= maxAttempts ? 'error' : 'pending'
        r.next_attempt_at = Date.now() + (res.retry_in_seconds ?? 60) * 1000
      } else {
        r.status = res.result
        r.is_update = false
      }
      r.duplicate_of = res.duplicate_of ?? r.duplicate_of
      r.target_table = res.target_table ?? r.target_table
      r.target_id = res.target_id ?? r.target_id
      r.claimed_by = null
      r.claimed_at = null
    }
  }
  async findFingerprintMatches(fps: string[], exclude: string[]) {
    await this.maybeFail('findFingerprintMatches')
    const map = new Map<string, string>()
    for (const p of this.posts.values()) {
      if (p.fingerprint && fps.includes(p.fingerprint) && !exclude.includes(p.id) &&
          ['saved', 'updated', 'ignored', 'duplicate', 'needs_manual_review'].includes(p.status)) {
        map.set(p.fingerprint, p.id)
      }
    }
    return map
  }
  async getTargetStates(targets: Array<{ table: string; id: string }>) {
    await this.maybeFail('getTargetStates')
    const m = new Map<string, 'review' | 'approved'>()
    for (const t of targets) {
      const s = this.targets.get(t.id)
      if (s) m.set(t.id, s)
    }
    return m
  }
  async backlog() {
    await tick()
    const pend = [...this.posts.values()].filter((p) => p.status === 'pending' || p.status === 'processing')
    const oldest = pend.reduce<number | null>((m, p) => (m == null || p.first_seen_at < m ? p.first_seen_at : m), null)
    return { count: pend.length, oldestAt: oldest == null ? null : new Date(oldest).toISOString() }
  }
  async countBacklog() {
    return (await this.backlog()).count
  }
  async finishRun(runId: string, stats: RunStats) {
    await this.maybeFail('finishRun')
    const r = [...this.runs.values()].find((x) => x.id === runId)
    if (r) {
      r.status = stats.status
      r.stats = stats
    }
  }
  async listRecoveryCandidates(): Promise<RecoveryCandidate[]> {
    const active = new Set(this.activeRecoveries().map((r) => r.group_key))
    return [...this.checkpoints.values()]
      .filter((c) => c.needs_recovery && !c.recovery_blocked && !active.has(c.group_key))
      .map((c) => ({ group_key: c.group_key, group_url: c.group_url, recovery_from: c.recovery_from, recovery_attempts: c.recovery_attempts }))
  }
  activeRecoveries() {
    return this.requests.filter((r) => r.kind === 'recovery' && ['launching', 'linked'].includes(r.status) && !r.completed)
  }
  async recoveryUsage(sinceIso: string) {
    const since = Date.parse(sinceIso)
    return {
      launchedSince: this.requests.filter((r) => r.kind === 'recovery' && r.status !== 'failed' && r.created >= since).length,
      active: this.activeRecoveries().length,
    }
  }
  async createLaunchRequest(kind: 'manual' | 'recovery', groupKey: string | null, input: Record<string, unknown>) {
    const id = `req-${++this.seq}`
    this.requests.push({ id, kind, status: 'launching', group_key: groupKey, input, apify_run_id: null, created: Date.now(), completed: false })
    return id
  }
  async linkLaunchRequest(id: string, apifyRunId: string) {
    const r = this.requests.find((q) => q.id === id)
    if (r && !r.apify_run_id) Object.assign(r, { apify_run_id: apifyRunId, status: 'linked' })
  }
  async failLaunchRequest(id: string) {
    const r = this.requests.find((q) => q.id === id)
    if (r && !r.apify_run_id) r.status = 'failed'
  }
  async blockRecovery(groupKey: string) {
    const c = this.checkpoints.get(groupKey)
    if (c) c.recovery_blocked = true
  }
  async findStaleRuns(minutes: number, limit: number) {
    return [...this.runs.entries()]
      .filter(([, r]) => r.status === 'running' && r.started < Date.now() - minutes * MIN)
      .slice(0, limit)
      .map(([k]) => k)
  }
  byFbId(id: string) {
    return [...this.posts.values()].find((p) => p.fb_post_id === id)
  }
}

// ------------------------------------------------------------------
// Apify y Gemini simulados
// ------------------------------------------------------------------
const GROUPS = ['https://www.facebook.com/groups/rentasmxl', 'https://www.facebook.com/groups/casasmxl']

class FakeApify implements ApifySource {
  runs = new Map<string, ApifyRunInfo & { items: ScrapedPost[]; input: RunInput }>()
  launched: Array<{ id: string; input: Record<string, unknown> }> = []
  getRunFailures = 0
  datasetCalls = 0
  addRun(id: string, items: ScrapedPost[], opts: { status?: string; startedAt?: string; input?: Partial<RunInput>; taskId?: string } = {}) {
    this.runs.set(id, {
      id, status: opts.status ?? 'SUCCEEDED', actorTaskId: opts.taskId ?? 'task1', defaultDatasetId: `ds-${id}`,
      startedAt: opts.startedAt ?? new Date().toISOString(), items,
      input: { startUrls: GROUPS, onlyPostsNewerThan: '30 minutes', resultsLimit: null, ...opts.input },
    })
  }
  async getRun(id: string) {
    await tick()
    if (this.getRunFailures > 0) {
      this.getRunFailures--
      throw new Error('Apify HTTP 502')
    }
    const r = this.runs.get(id)
    if (!r) throw new Error('no run')
    return r
  }
  async getDatasetItems(datasetId: string) {
    await tick()
    this.datasetCalls++
    return [...this.runs.values()].find((r) => r.defaultDatasetId === datasetId)?.items ?? []
  }
  async getRunInput(id: string) {
    return (this.runs.get(id) as { input: RunInput }).input
  }
  async launchRun(input: Record<string, unknown>) {
    const id = `rec-${this.launched.length + 1}`
    this.launched.push({ id, input })
    return { id }
  }
}

class FakeGemini implements PostProcessor {
  calls: string[] = []
  updates: string[] = []
  saved = new Map<string, string>() // source_post_key → id (simula properties.source_post_key)
  failNext = 0
  maxPerRun = Infinity
  /** Resultado fijo para la siguiente tanda. */
  next: ProcessOutcome | null = null
  contexts: Array<PostContext | undefined> = []
  async process(
    posts: ScrapedPost[],
    updateTargets: Map<ScrapedPost, { table: 'properties' | 'demands'; id: string }>,
    _batchIds: Map<ScrapedPost, string>,
    _deadline: number,
    sourceKeys: Map<ScrapedPost, string>,
    contexts: Map<ScrapedPost, PostContext>,
  ) {
    this.contexts = posts.map((p) => contexts.get(p))
    const fixed = this.next
    if (fixed) {
      this.next = null
      return { outcomes: new Map(posts.map((p) => [p, fixed])), geminiRequests: 1 }
    }
    const outcomes = new Map<ScrapedPost, ProcessOutcome>()
    let geminiRequests = 0
    for (const post of posts) {
      await tick()
      const key = sourceKeys.get(post)
      if (key && this.saved.has(key) && !updateTargets.has(post)) {
        outcomes.set(post, { status: 'saved', table: 'properties', id: this.saved.get(key) as string })
        continue
      }
      if (geminiRequests >= this.maxPerRun) {
        outcomes.set(post, { status: 'deferred' })
        continue
      }
      geminiRequests++
      this.calls.push(post.legacyId ?? '?')
      if (this.failNext > 0) {
        this.failNext--
        outcomes.set(post, { status: 'error', error: 'Gemini 503 UNAVAILABLE' })
        continue
      }
      const target = updateTargets.get(post)
      if (target) {
        this.updates.push(post.legacyId ?? '?')
        outcomes.set(post, { status: 'updated', table: target.table, id: target.id })
      } else {
        const id = `prop-${post.legacyId}`
        if (key) this.saved.set(key, id)
        outcomes.set(post, { status: 'saved', table: 'properties', id })
      }
    }
    return { outcomes, geminiRequests }
  }
}

function post(id: string, opts: Partial<ScrapedPost> & { group?: string; minutesAgo?: number; author?: string } = {}): ScrapedPost {
  const group = opts.group ?? 'rentasmxl'
  return {
    legacyId: id,
    url: `https://www.facebook.com/groups/${group}/posts/${id}/?__cft__[0]=tracking`,
    facebookUrl: `https://www.facebook.com/groups/${group}`,
    time: new Date(Date.now() - (opts.minutesAgo ?? 5) * MIN).toISOString(),
    text: opts.text ?? `Rento casa en colonia Nueva, 2 recámaras, minisplit, $8,500 al mes. Anuncio ${id}`,
    user: { id: opts.author ?? `user-${id}`, name: 'Juan' },
    groupTitle: group,
    attachments: [{ id: `photo-${id}`, thumbnail: `https://scontent.fbcdn.net/x.jpg?oh=${Math.random()}` }],
    ...opts,
  }
}

function setup(overrides: Partial<SyncConfig> = {}) {
  const store = new MemoryStore()
  const apify = new FakeApify()
  const gemini = new FakeGemini()
  let n = 0
  const config = (cfg: Partial<SyncConfig> = {}): SyncConfig => ({
    ...DEFAULT_SYNC_CONFIG,
    expectedTaskId: 'task1',
    processingDeadlineMs: Date.now() + 30_000,
    ...overrides,
    ...cfg,
  })
  const deps = () => ({ store, apify, processor: gemini, holder: `h-${++n}` })
  const sync = (runId: string, cfg: Partial<SyncConfig> = {}) =>
    runIncrementalSync(deps(), { apifyRunId: runId, eventType: 'ACTOR.RUN.SUCCEEDED' }, config(cfg))
  const drain = (cfg: Partial<SyncConfig> = {}) => drainQueue(deps(), config(cfg))
  return { store, apify, gemini, sync, drain }
}

const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()

// ------------------------------------------------------------------
// Utilidades de identidad
// ------------------------------------------------------------------
test('ID de Facebook: legacyId, URL y fallback', () => {
  assert.equal(extractFacebookPostId({ legacyId: '123456789' } as ScrapedPost), '123456789')
  assert.equal(extractFacebookPostId({ url: 'https://m.facebook.com/groups/x/permalink/987654321/' } as ScrapedPost), '987654321')
  assert.equal(extractFacebookPostId({ url: 'https://facebook.com/permalink.php?story_fbid=55555555&id=1' } as ScrapedPost), '55555555')
  assert.equal(extractFacebookPostId({ id: 'UzpfSTEw' } as ScrapedPost), 'UzpfSTEw')
})

test('URL canónica ignora host móvil, tracking y mayúsculas del grupo', () => {
  assert.equal(
    canonicalizeFacebookUrl('https://m.facebook.com/groups/RentasMXL/posts/123456/?__cft__[0]=abc#x'),
    'https://www.facebook.com/groups/rentasmxl/posts/123456',
  )
  assert.equal(canonicalizeFacebookUrl('https://evil.com/groups/a/posts/1'), null)
})

test('hash de contenido no cambia por tokens de fbcdn; sí por texto', () => {
  const a = post('1')
  const b = { ...a, attachments: [{ id: 'photo-1', thumbnail: 'https://scontent.fbcdn.net/x.jpg?oh=otro' }] }
  assert.equal(computeContentHash(a), computeContentHash(b))
  assert.notEqual(computeContentHash(a), computeContentHash({ ...a, text: a.text + ' ya con estacionamiento' }))
})

test('huella: textos cortos/genéricos de autores distintos no colisionan', () => {
  assert.equal(computeFingerprint({ text: 'Busco casa en renta', user: { id: 'a' } } as ScrapedPost), null)
  const t = 'Rento departamento amueblado en Calafia con minisplit y cochera techada'
  assert.notEqual(
    computeFingerprint({ text: t, user: { id: 'a' } } as ScrapedPost),
    computeFingerprint({ text: t, user: { id: 'b' } } as ScrapedPost),
  )
})

// ------------------------------------------------------------------
// Escenarios obligatorios
// ------------------------------------------------------------------
test('1. primera extracción con publicaciones nuevas', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101'), post('102'), post('201', { group: 'casasmxl' })])
  const res = await sync('r1')
  assert.equal(res.status, 'succeeded')
  assert.equal(res.posts_new, 3)
  assert.equal(res.posts_saved, 3)
  assert.equal(res.gemini_requests, 3)
  assert.equal(res.checkpoint_advanced, true)
  assert.equal(res.groups_processed, 2)
  assert.equal(store.checkpoints.get('g:rentasmxl')?.status, 'ok')
  assert.equal(gemini.calls.length, 3)
})

test('2. segunda extracción sin publicaciones nuevas: 0 llamadas a Gemini', async () => {
  const { apify, gemini, sync } = setup()
  const items = [post('101'), post('102')]
  apify.addRun('r1', items)
  await sync('r1')
  // Mismas publicaciones, URLs de foto con token distinto (como pasa en Facebook).
  apify.addRun('r2', items.map((p) => ({ ...p, attachments: [{ id: `photo-${p.legacyId}`, thumbnail: 'https://scontent.fbcdn.net/y.jpg?oh=nuevo' }] })))
  const res = await sync('r2')
  assert.equal(res.posts_new, 0)
  assert.equal(res.posts_duplicate, 2)
  assert.equal(res.gemini_requests, 0)
  assert.equal(gemini.calls.length, 2)
})

test('3. una nueva y varias repetidas: solo la nueva va a Gemini', async () => {
  const { apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101'), post('102'), post('103')])
  await sync('r1')
  apify.addRun('r2', [post('101'), post('102'), post('103'), post('104'), post('104')])
  const res = await sync('r2')
  assert.equal(res.posts_new, 1)
  assert.equal(res.posts_duplicate, 4) // 3 existentes + 1 repetida dentro del dataset
  assert.deepEqual(gemini.calls.slice(3), ['104'])
})

test('4a. publicación modificada pendiente de revisión: se actualiza el registro', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  await sync('r1')
  store.targets.set('prop-101', 'review')
  apify.addRun('r2', [post('101', { text: 'Rento casa en colonia Nueva, AHORA $7,900, 2 recámaras y minisplit' })])
  const res = await sync('r2')
  assert.equal(res.posts_updated, 1)
  assert.deepEqual(gemini.updates, ['101'])
  assert.equal(store.byFbId('101')?.status, 'updated')
})

test('4b. publicación modificada ya aprobada: no se sobrescribe, va a revisión manual', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  await sync('r1')
  store.targets.set('prop-101', 'approved')
  apify.addRun('r2', [post('101', { text: 'Texto editado por el autor con otro precio y otra zona distinta' })])
  await sync('r2')
  assert.equal(store.byFbId('101')?.status, 'needs_manual_review')
  assert.equal(gemini.calls.length, 1)
})

test('5. mismo anuncio compartido en distintos grupos: se procesa una sola vez', async () => {
  const { store, apify, gemini, sync } = setup()
  const text = 'Rento departamento amueblado en Calafia con minisplit y cochera techada, $9,000'
  apify.addRun('r1', [
    post('101', { group: 'rentasmxl', text, author: 'ana' }),
    post('201', { group: 'casasmxl', text, author: 'ana' }),
  ])
  const res = await sync('r1')
  assert.equal(res.posts_new, 2) // dos posts de Facebook distintos…
  assert.equal(gemini.calls.length, 1) // …pero un solo anuncio
  apify.addRun('r1b', [])
  await sync('r1b') // la copia pospuesta se resuelve como duplicado, sin Gemini
  assert.equal(gemini.calls.length, 1)
  const dup = [store.byFbId('101'), store.byFbId('201')].find((p) => p?.status === 'duplicate')
  assert.ok(dup?.duplicate_of)
  // Más tarde vuelve a aparecer en un tercer grupo → tampoco gasta Gemini.
  apify.addRun('r2', [post('301', { group: 'otro', text, author: 'ana' })])
  await sync('r2')
  assert.equal(gemini.calls.length, 1)
  assert.equal(store.byFbId('301')?.status, 'duplicate')
})

test('5b. textos iguales de autores distintos NO se marcan como duplicado', async () => {
  const { apify, gemini, sync } = setup()
  const text = 'Rento cuarto amueblado cerca de la UABC, servicios incluidos, solo estudiantes'
  apify.addRun('r1', [post('101', { text, author: 'a' }), post('102', { text, author: 'b' })])
  await sync('r1')
  assert.equal(gemini.calls.length, 2)
})

test('6. dos ejecuciones simultáneas: ambas ingieren, solo una clasifica', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101'), post('102')])
  apify.addRun('r2', [post('102'), post('103')])
  const [a, b] = await Promise.all([sync('r1'), sync('r2')])
  const skipped = [a, b].filter((r) => r.processing_skipped_reason)
  assert.equal(skipped.length, 1, 'una de las dos no toma el lock')
  assert.equal(store.posts.size, 3, 'sin filas duplicadas')
  assert.equal(new Set(gemini.calls).size, gemini.calls.length, 'ningún post se clasifica dos veces')
  assert.equal(store.lock, null, 'el lock se libera')
  // Lo que quedó en cola lo toma la siguiente corrida.
  apify.addRun('r3', [])
  await sync('r3')
  assert.equal(await store.countBacklog(), 0)
  assert.deepEqual([...gemini.calls].sort(), ['101', '102', '103'])
})

test('7. webhook recibido dos veces: la segunda entrega se omite', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  const first = await sync('r1')
  const second = await sync('r1')
  assert.equal(first.skipped, false)
  assert.equal(second.skipped, true)
  assert.equal(second.reason, 'already_processed')
  assert.equal(apify.datasetCalls, 1)
  assert.equal(gemini.calls.length, 1)
  assert.equal([...store.runs.values()][0].deliveries, 2)
})

test('7b. entregas concurrentes del mismo webhook: solo una trabaja', async () => {
  const { apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  const results = await Promise.all([sync('r1'), sync('r1')])
  assert.equal(results.filter((r) => r.skipped && r.reason === 'in_progress').length, 1)
  assert.equal(gemini.calls.length, 1)
})

test('8a. caída temporal de Supabase: se reintenta y la corrida completa', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('101')])
  store.failures.ingest = 2 // dos fallos seguidos, el tercer intento funciona
  const res = await sync('r1')
  assert.equal(res.status, 'succeeded')
  assert.equal(res.posts_new, 1)
})

test('8b. caída prolongada de Supabase: falla, pide reenvío y NO avanza el checkpoint', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r0', [post('100', { minutesAgo: 60 })])
  await sync('r0')
  const before = store.checkpoints.get('g:rentasmxl')?.newest_post_id
  apify.addRun('r1', [post('101')])
  store.failures.ingest = 10
  const res = await sync('r1')
  assert.equal(res.status, 'failed')
  assert.equal(res.retryable, true, 'el webhook responde 5xx para que Apify reintente')
  assert.equal(store.checkpoints.get('g:rentasmxl')?.newest_post_id, before)
  // Apify reenvía el webhook y ahora Supabase responde.
  store.failures.ingest = 0
  const retry = await sync('r1')
  assert.equal(retry.reason, 'retry')
  assert.equal(retry.status, 'succeeded')
  assert.equal(store.checkpoints.get('g:rentasmxl')?.newest_post_id, '101')
})

test('9a. corrida de Apify fallida/expirada: guarda lo parcial, no avanza checkpoint, cuenta errores', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r0', [post('100', { minutesAgo: 60 })])
  await sync('r0')
  apify.addRun('r1', [post('101')], { status: 'TIMED-OUT' })
  const res = await sync('r1')
  assert.equal(res.status, 'partial')
  assert.equal(res.checkpoint_advanced, false)
  assert.equal(store.checkpoints.get('g:rentasmxl')?.newest_post_id, '100')
  assert.equal(store.checkpoints.get('g:rentasmxl')?.errors, 1)
  assert.ok(store.byFbId('101'), 'lo extraído no se pierde')
  assert.ok(gemini.calls.includes('101'), 'y se clasifica igual')
})

test('9b. error transitorio de la API de Apify: se reintenta', async () => {
  const { apify, sync } = setup()
  apify.addRun('r1', [post('101')])
  apify.getRunFailures = 1
  const res = await sync('r1')
  assert.equal(res.status, 'succeeded')
})

test('9c. corrida de otra Task: se rechaza ANTES de escribir nada', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')], { taskId: 'ajena' })
  const res = await sync('r1')
  assert.equal(res.rejected, true)
  assert.equal(res.retryable, false)
  assert.equal(store.runs.size, 0, 'no queda registro en el historial')
  assert.equal(store.posts.size, 0, 'no se ingiere nada')
  assert.equal(apify.datasetCalls, 0, 'ni siquiera se descarga el dataset')
  assert.equal(gemini.calls.length, 0)
})

test('10. error de Gemini: queda en cola con espera progresiva y se recupera', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  gemini.failNext = 1
  const res = await sync('r1')
  assert.equal(res.posts_failed, 1)
  const row = store.byFbId('101')
  assert.equal(row?.status, 'pending')
  assert.equal(row?.attempts, 1)
  assert.ok((row?.next_attempt_at ?? 0) > Date.now(), 'espera antes de reintentar')
  // Cumplida la espera, la siguiente corrida lo clasifica.
  ;(row as Row).next_attempt_at = Date.now() - 1
  apify.addRun('r2', [])
  await sync('r2')
  assert.equal(store.byFbId('101')?.status, 'saved')
})

test('11. recuperación después de una extracción fallida: sin pérdidas ni duplicados', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101'), post('102')], { status: 'FAILED' })
  await sync('r1')
  apify.addRun('r2', [post('101'), post('102'), post('103')])
  const res = await sync('r2')
  assert.equal(res.status, 'succeeded')
  assert.equal(store.posts.size, 3)
  assert.deepEqual([...gemini.calls].sort(), ['101', '102', '103'])
  const cp = store.checkpoints.get('g:rentasmxl')
  assert.equal(cp?.errors, 0)
  assert.equal(cp?.status, 'ok')
})

test('12. publicaciones fuera de orden (y fijadas): el checkpoint no retrocede', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('105', { minutesAgo: 2 }), post('101', { minutesAgo: 30 })])
  await sync('r1')
  assert.equal(store.checkpoints.get('g:rentasmxl')?.newest_post_id, '105')
  // Llega tarde un post más viejo + el fijado de siempre.
  apify.addRun('r2', [post('099', { minutesAgo: 600 }), post('101', { minutesAgo: 30 })])
  const res = await sync('r2')
  assert.equal(res.posts_new, 1, 'el post tardío se ingiere')
  assert.equal(store.checkpoints.get('g:rentasmxl')?.newest_post_id, '105', 'pero no retrocede el checkpoint')
})

test('13. sin tiempo para Gemini: lo pendiente queda en cola y se drena en las siguientes corridas', async () => {
  const { store, apify, gemini, sync } = setup()
  gemini.maxPerRun = 2
  apify.addRun('r1', [post('101'), post('102'), post('103'), post('104'), post('105')])
  const res = await sync('r1')
  assert.equal(res.posts_saved, 2)
  assert.equal(res.backlog_pending, 3)
  for (const id of ['r2', 'r3']) {
    apify.addRun(id, [])
    await sync(id)
  }
  assert.equal(await store.countBacklog(), 0)
  assert.equal(gemini.calls.length, 5)
})

test('extracción manual: etiqueta su lote y no descarta nada por fecha', async () => {
  const { store, apify, sync } = setup()
  const reqId = await store.createLaunchRequest('manual', null, { onlyPostsNewerThan: '2026-11-20' })
  await store.linkLaunchRequest(reqId, 'manual')
  apify.addRun('manual', [post('101', { minutesAgo: 5 }), post('090', { minutesAgo: 60 * 48 })], {
    input: { onlyPostsNewerThan: '2026-11-20' },
  })
  const m = await sync('manual')
  assert.equal(m.run_kind, 'manual')
  assert.equal(m.posts_discarded, 0)
  assert.equal(m.posts_new, 2)
  assert.equal(store.byFbId('090')?.import_batch_id, reqId)
  // Una corrida programada posterior no hereda nada de la manual.
  apify.addRun('sched', [post('102', { minutesAgo: 5 })])
  const s2 = await sync('sched')
  assert.equal(s2.run_kind, 'scheduled')
  assert.equal(store.byFbId('102')?.import_batch_id, null)
})

// ==================================================================
// RS-002
// ==================================================================

test('RS002-1. ventana: parseo de onlyPostsNewerThan relativo, absoluto y desconocido', () => {
  const start = '2026-11-28T12:00:00.000Z'
  assert.equal(parseNewerThan('30 minutes', start), '2026-11-28T11:30:00.000Z')
  assert.equal(parseNewerThan('1 hour', start), '2026-11-28T11:00:00.000Z')
  assert.equal(parseNewerThan('2026-11-27', start), '2026-11-27T00:00:00.000Z')
  assert.equal(parseNewerThan('2026-11-28T09:50:00', start), '2026-11-28T09:50:00.000Z') // sin zona = UTC
  assert.equal(parseNewerThan(null, start), null)
  assert.equal(parseNewerThan('ayer', start), undefined)
})

test('RS002-2. resultsLimit alcanzado (alcance "total", opcional): no avanza el checkpoint y se marca recuperación', async () => {
  const { store, apify, sync } = setup({ resultsLimitScope: 'total' })
  apify.addRun('r0', [post('100')], { startedAt: iso(20 * MIN) })
  await sync('r0')
  const before = store.checkpoints.get('g:rentasmxl')?.covered_until
  apify.addRun('r1', [post('101'), post('102'), post('103')], { startedAt: iso(5 * MIN), input: { resultsLimit: 3 } })
  const res = await sync('r1')
  assert.equal(res.truncated_groups, 2, 'con alcance "total" ambos grupos quedan incompletos')
  assert.equal(res.checkpoint_advanced, false)
  const cp = store.checkpoints.get('g:rentasmxl')
  assert.equal(cp?.covered_until, before)
  assert.equal(cp?.needs_recovery, true)
  assert.ok(res.alerts.some((a) => a.includes('resultsLimit')))
  assert.equal(store.posts.size, 4, 'lo extraído sí se guarda')
})

test('RS002-3. resultsLimit por grupo (per_url): solo el grupo que llegó al tope', async () => {
  const { store, apify, sync } = setup({ resultsLimitScope: 'per_url' })
  apify.addRun('r1', [post('101'), post('102'), post('201', { group: 'casasmxl' })], { input: { resultsLimit: 2 } })
  const res = await sync('r1')
  assert.equal(res.truncated_groups, 1)
  assert.equal(store.checkpoints.get('g:rentasmxl')?.needs_recovery, true)
  assert.equal(store.checkpoints.get('g:casasmxl')?.needs_recovery, false)
})

test('RS002-4. hueco entre corridas detectado; recuperación desactivada → solo alerta', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('101', { minutesAgo: 200 })], { startedAt: iso(190 * MIN) })
  await sync('r1')
  const covered = store.checkpoints.get('g:rentasmxl')?.covered_until
  apify.addRun('r2', [post('102')], { startedAt: iso(2 * MIN) }) // 3 h después, ventana 30 min
  const res = await sync('r2')
  const cp = store.checkpoints.get('g:rentasmxl')
  assert.equal(cp?.needs_recovery, true)
  assert.equal(cp?.covered_until, covered, 'el checkpoint efectivo no salta el hueco')
  assert.equal(cp?.recovery_from, covered)
  assert.equal(apify.launched.length, 0)
  assert.ok(res.alerts.some((a) => a.includes('recuperación automática desactivada')))
})

test('RS002-5. recuperación activada: lanza corrida acotada y al terminar cierra el hueco', async () => {
  const { store, apify, sync } = setup({ recovery: { ...DEFAULT_RECOVERY_CONFIG, enabled: true } })
  apify.addRun('r1', [post('101', { minutesAgo: 200 })], { startedAt: iso(190 * MIN) })
  await sync('r1')
  const covered = store.checkpoints.get('g:rentasmxl')?.covered_until as string
  apify.addRun('r2', [post('102')], { startedAt: iso(2 * MIN) })
  const res = await sync('r2')
  assert.equal(res.recovery_launched, 2, 'un hueco por grupo')
  const launch = apify.launched.find((l) => (l.input.startUrls as Array<{ url: string }>)[0].url.endsWith('rentasmxl'))
  assert.ok(launch)
  assert.equal(launch?.input.resultsLimit, DEFAULT_RECOVERY_CONFIG.baseResultsLimit)
  assert.equal(launch?.input.viewOption, 'CHRONOLOGICAL')
  assert.equal(
    launch?.input.onlyPostsNewerThan,
    new Date(Date.parse(covered) - DEFAULT_RECOVERY_CONFIG.marginMinutes * MIN).toISOString().slice(0, 19),
    'desde el checkpoint efectivo menos el margen',
  )
  // Llega el webhook de la recuperación (con el post que se había perdido).
  apify.addRun(launch!.id, [post('150', { minutesAgo: 120 })], {
    startedAt: new Date().toISOString(),
    input: { startUrls: [GROUPS[0]], onlyPostsNewerThan: launch!.input.onlyPostsNewerThan as string, resultsLimit: 60 },
  })
  const rec = await sync(launch!.id)
  assert.equal(rec.run_kind, 'recovery')
  assert.ok(store.byFbId('150'), 'el post del hueco se recupera')
  const cp = store.checkpoints.get('g:rentasmxl')
  assert.equal(cp?.needs_recovery, false)
  assert.ok((cp?.covered_until as string) > covered)
  assert.equal(store.requests.find((r) => r.apify_run_id === launch!.id)?.completed, true)
})

test('RS002-6. límites de costo: tope diario de recuperaciones', async () => {
  const { store, apify, sync } = setup({ recovery: { ...DEFAULT_RECOVERY_CONFIG, enabled: true, maxRunsPerDay: 1 } })
  apify.addRun('r1', [], { startedAt: iso(190 * MIN) })
  await sync('r1')
  apify.addRun('r2', [], { startedAt: iso(2 * MIN) })
  const res = await sync('r2')
  assert.equal(res.recovery_launched, 1, 'dos grupos con hueco, pero solo 1 corrida permitida por día')
  apify.addRun('r3', [], { startedAt: new Date().toISOString() })
  const res3 = await sync('r3')
  assert.equal(res3.recovery_launched, 0)
  assert.ok(res3.alerts.some((a) => a.includes('Límite de recuperaciones')))
  assert.equal(apify.launched.length, 1)
  assert.equal(store.requests.filter((r) => r.kind === 'recovery').length, 1)
})

test('RS002-7. recuperación truncada: límite creciente con tope y bloqueo tras N intentos', async () => {
  const rc = { ...DEFAULT_RECOVERY_CONFIG, enabled: true, maxRunsPerDay: 50, maxConcurrent: 5, maxAttempts: 3 }
  const { store, apify, sync } = setup({ recovery: rc, resultsLimitScope: 'per_url' })
  apify.addRun('r1', [], { startedAt: iso(190 * MIN), input: { startUrls: [GROUPS[0]] } })
  await sync('r1')
  apify.addRun('r2', [], { startedAt: iso(100 * MIN), input: { startUrls: [GROUPS[0]] } })
  await sync('r2')
  const limits: unknown[] = []
  for (let i = 0; i < 4; i++) {
    const launch = apify.launched[i]
    if (!launch) break
    limits.push(launch.input.resultsLimit)
    const n = launch.input.resultsLimit as number
    // Cada recuperación vuelve a llegar al tope (grupo muy activo).
    apify.addRun(launch.id, Array.from({ length: n }, (_, k) => post(`${9000 + i * 1000 + k}`)), {
      startedAt: new Date().toISOString(),
      input: { startUrls: [GROUPS[0]], onlyPostsNewerThan: launch.input.onlyPostsNewerThan as string, resultsLimit: n },
    })
    await sync(launch.id)
  }
  assert.deepEqual(limits, [60, 120, 240], 'el límite crece x2 hasta el tope')
  const cp = store.checkpoints.get('g:rentasmxl')
  assert.equal(cp?.recovery_blocked, true, 'tras 3 intentos truncados queda bloqueado (decisión manual)')
  assert.equal(apify.launched.length, 3)
})

test('RS002-8. hueco mayor a la antigüedad máxima: se bloquea sin gastar', async () => {
  const { store, apify, sync } = setup({ recovery: { ...DEFAULT_RECOVERY_CONFIG, enabled: true, maxLookbackHours: 2 } })
  apify.addRun('r1', [], { startedAt: iso(5 * 60 * MIN) })
  await sync('r1')
  apify.addRun('r2', [], { startedAt: iso(MIN) })
  const res = await sync('r2')
  assert.equal(apify.launched.length, 0)
  assert.equal(store.checkpoints.get('g:rentasmxl')?.recovery_blocked, true)
  assert.ok(res.alerts.some((a) => a.includes('hueco mayor')))
})

test('RS002-9. seguridad: sin APIFY_TASK_ID configurado no se procesa nada', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('101')])
  const res = await sync('r1', { expectedTaskId: '' })
  assert.equal(res.rejected, true)
  assert.equal(store.runs.size, 0)
  assert.equal(apify.datasetCalls, 0)
})

test('RS002-10. seguridad: corrida sin actorTaskId (p. ej. ejecución directa del actor) se rechaza', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('101')])
  ;(apify.runs.get('r1') as ApifyRunInfo).actorTaskId = null
  const res = await sync('r1')
  assert.equal(res.rejected, true)
  assert.equal(store.runs.size, 0)
})

test('RS002-11. carrera manual: el webhook llega ANTES de que se guarde el apify_run_id', async () => {
  const { store, apify, sync } = setup()
  const reqId = await store.createLaunchRequest('manual', null, { onlyPostsNewerThan: '2026-11-20' })
  // La ruta lanzó la corrida pero aún no guardó el vínculo…
  apify.addRun('m1', [post('101')], { input: { onlyPostsNewerThan: '2026-11-20' } })
  const res = await sync('m1')
  assert.equal(res.run_kind, 'manual', 'el webhook reclama la solicitud por su input exacto')
  assert.equal(store.byFbId('101')?.import_batch_id, reqId)
  // …y luego la ruta intenta vincular: no pisa nada.
  await store.linkLaunchRequest(reqId, 'm1')
  assert.equal(store.requests.filter((r) => r.apify_run_id === 'm1').length, 1)
  // Una corrida programada simultánea con otro input no se confunde.
  await store.createLaunchRequest('manual', null, { onlyPostsNewerThan: '2026-11-25' })
  apify.addRun('s1', [post('102')])
  assert.equal((await sync('s1')).run_kind, 'scheduled')
})

test('RS002-12. webhook interrumpido: la corrida abandonada se recupera sola', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('dead', [post('101'), post('102')])
  // La función murió justo después de registrar la corrida (timeout/crash).
  await store.beginRun('dead')
  store.runs.get('dead')!.started = Date.now() - 15 * MIN
  apify.addRun('r2', [post('103')])
  const res = await sync('r2')
  assert.ok(res.alerts.some((a) => a.includes('dead')), 'se reporta la recuperación')
  assert.ok(store.byFbId('101') && store.byFbId('102'), 'los posts de la corrida interrumpida entran a la cola')
  assert.equal(store.runs.get('dead')?.status, 'succeeded')
  assert.equal(new Set(gemini.calls).size, gemini.calls.length, 'sin clasificaciones repetidas')
})

test('RS002-13. "Procesar pendientes" también recupera corridas interrumpidas sin Apify nuevo', async () => {
  const { store, apify, drain } = setup()
  apify.addRun('dead', [post('101')])
  await store.beginRun('dead')
  store.runs.get('dead')!.started = Date.now() - 15 * MIN
  const stats = await drain()
  assert.ok(store.byFbId('101'))
  assert.ok(stats.alerts.some((a) => a.includes('dead')))
  assert.equal(apify.launched.length, 0, 'no lanza extracciones nuevas')
})

test('RS002-14. idempotencia: proceso muere entre guardar el anuncio y confirmar la cola', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  store.failures.complete = 10 // guarda la propiedad pero no logra confirmar la cola
  await sync('r1').catch(() => undefined)
  assert.equal(gemini.saved.size, 1, 'la propiedad quedó guardada')
  assert.equal(store.byFbId('101')?.status, 'processing', 'la cola quedó sin confirmar')
  store.failures.complete = 0
  store.byFbId('101')!.claimed_at = Date.now() - 10 * MIN // claim abandonado
  apify.addRun('r2', [])
  await sync('r2')
  assert.equal(store.byFbId('101')?.status, 'saved')
  assert.equal(store.byFbId('101')?.target_id, 'prop-101', 'se vincula al registro existente')
  assert.equal(gemini.calls.length, 1, 'sin segunda llamada a Gemini ni registro duplicado')
})

test('RS002-15. modificación concurrente mientras se clasifica: termina como actualización', async () => {
  const { store, apify, gemini, sync } = setup()
  store.targets.set('prop-101', 'review')
  apify.addRun('r1', [post('101')])
  let injected = false
  store.onComplete = () => {
    if (injected) return
    injected = true
    // Otra corrida ingiere la versión editada justo antes de confirmar.
    void store.ingest('x', [
      { ...(store.byFbId('101') as Row), content_hash: 'v2', raw: post('101', { text: 'Precio nuevo $7,000 en colonia Nueva, 2 recámaras' }) },
    ])
  }
  await sync('r1')
  const row = store.byFbId('101')
  assert.equal(row?.status, 'pending', 'no se cierra con la versión vieja')
  assert.equal(row?.is_update, true, 'queda como actualización del registro recién creado')
  apify.addRun('r2', [])
  await sync('r2')
  assert.deepEqual(gemini.updates, ['101'])
  assert.equal(store.byFbId('101')?.status, 'updated')
})

test('RS002-16. capacidad de Gemini: métricas por corrida y alertas de cola', async () => {
  const { apify, gemini, sync } = setup({ backlogAlertThreshold: 2 })
  gemini.maxPerRun = 2
  apify.addRun('r1', [post('101'), post('102'), post('103'), post('104'), post('105')])
  const res = await sync('r1')
  assert.equal(res.posts_new, 5, 'recibidas')
  assert.equal(res.posts_claimed, 5)
  assert.equal(res.posts_processed, 2, 'procesadas')
  assert.equal(res.posts_deferred, 3)
  assert.equal(res.gemini_requests, 2)
  assert.ok(res.processing_ms >= 0)
  assert.equal(res.backlog_pending, 3)
  assert.ok(res.alerts.some((a) => a.includes('Cola con 3 pendientes')))
})

test('RS002-17. alerta por antigüedad del pendiente más antiguo', async () => {
  const { store, apify, sync } = setup({ oldestPendingAlertMinutes: 30 })
  apify.addRun('r1', [post('101')])
  await store.ingest('x', [toIngestRow(post('099'))])
  store.byFbId('099')!.first_seen_at = Date.now() - 3 * 60 * MIN
  store.byFbId('099')!.next_attempt_at = Date.now() + 60 * MIN // en espera de reintento
  const res = await sync('r1')
  assert.ok(res.alerts.some((a) => a.includes('pendiente más antiguo')))
})

test('RS005. El actor aplica resultsLimit POR GRUPO (verificado): ese es el valor por defecto', () => {
  assert.equal(DEFAULT_SYNC_CONFIG.resultsLimitScope, 'per_url')
  assert.equal(parseResultsLimitScope(undefined), 'per_url')
  assert.equal(parseResultsLimitScope(''), 'per_url')
  assert.equal(parseResultsLimitScope('per_url'), 'per_url')
  assert.equal(parseResultsLimitScope('otra-cosa'), 'per_url')
  assert.equal(parseResultsLimitScope('total'), 'total')
})

test('historial por grupo: cada corrida anota lo extraído y lo nuevo, sin perder la deduplicación global', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('101'), post('102'), post('201', { group: 'casasmxl' })], { input: { resultsLimit: 9 } })
  assert.deepEqual((await sync('r1')).group_stats, [
    { group_key: 'g:rentasmxl', extracted: 2, new: 2, updated: 0, truncated: false },
    { group_key: 'g:casasmxl', extracted: 1, new: 1, updated: 0, truncated: false },
  ])
  // Las mismas publicaciones desde otra cuenta u otra corrida no cuentan como nuevas.
  apify.addRun('r2', [post('101'), post('103')], { input: { resultsLimit: 9 } })
  assert.deepEqual((await sync('r2')).group_stats[0], { group_key: 'g:rentasmxl', extracted: 2, new: 1, updated: 0, truncated: false })
  assert.equal(store.posts.size, 4)
})

test('una corrida detenida por su tope de costo no da nada por cubierto aunque diga SUCCEEDED', async () => {
  const { store, apify, sync } = setup()
  apify.addRun('r1', [post('101')], { input: { resultsLimit: 9 } })
  Object.assign(apify.runs.get('r1') as object, { chargeLimitReached: true })
  const res = await sync('r1')
  assert.deepEqual([res.checkpoint_advanced, res.truncated_groups, store.checkpoints.get('g:rentasmxl')?.needs_recovery], [false, 2, true])
  assert.equal(store.posts.size, 1, 'lo pagado sí se guarda')
})

test('recuperación: si no se sabe si arrancó, no se repite ni se marca fallida', async () => {
  const { store, apify, sync } = setup({ recovery: { ...DEFAULT_RECOVERY_CONFIG, enabled: true } })
  apify.addRun('r1', [post('101', { minutesAgo: 200 })], { startedAt: iso(190 * MIN) })
  await sync('r1')
  let calls = 0
  apify.launchRun = async () => (calls++, { unknown: true }) as never
  apify.addRun('r2', [post('102')], { startedAt: iso(2 * MIN) })
  const res = await sync('r2')
  assert.deepEqual([calls, res.recovery_launched, store.requests.map((r) => r.status)], [2, 2, ['launching', 'launching']])
  apify.addRun('r3', [post('103')], { startedAt: iso(1 * MIN) })
  await sync('r3')
  assert.equal(calls, 2, 'la solicitud pendiente cuenta como activa')
  // Un fallo de red al lanzar tampoco se reintenta.
  const w = setup({ recovery: { ...DEFAULT_RECOVERY_CONFIG, enabled: true } })
  w.apify.addRun('r1', [post('101', { minutesAgo: 200 })], { startedAt: iso(190 * MIN) })
  await w.sync('r1')
  let tries = 0
  w.apify.launchRun = async () => { tries++; throw new Error('corte') }
  w.apify.addRun('r2', [post('102')], { startedAt: iso(2 * MIN) })
  await w.sync('r2')
  assert.equal(tries, 2, 'una vez por grupo')
})

test('Gemini saturado: nada se pierde ni gasta intentos, por muchas veces que pase', async () => {
  const { store, apify, gemini, sync } = setup()
  apify.addRun('r1', [post('101')])
  gemini.next = { status: 'saturated', retryInSeconds: 120, error: 'Gemini saturado' }
  const first = await sync('r1')
  assert.deepEqual([first.posts_failed, first.posts_deferred, first.posts_processed, first.error_messages], [0, 1, 0, ['Gemini saturado']])
  for (let i = 2; i < 9; i++) {
    const p = store.byFbId('101') as { status: string; attempts: number; next_attempt_at: number | null }
    assert.deepEqual([p.status, p.attempts], ['pending', 0])
    p.next_attempt_at = null
    gemini.next = { status: 'saturated', retryInSeconds: 120, error: 'Gemini saturado' }
    apify.addRun(`r${i}`, [])
    await sync(`r${i}`)
  }
  ;(store.byFbId('101') as { next_attempt_at: number | null }).next_attempt_at = null
  apify.addRun('r9', [])
  assert.equal((await sync('r9')).posts_saved, 1)
})

test('lo dudoso queda para una persona, con motivo, versión y fotos; al recuperarlo conserva su contexto', async () => {
  const { store, apify, gemini, sync } = setup()
  const sent: Completion[] = []
  const complete = store.complete.bind(store)
  store.complete = async (h, r, m) => { sent.push(...r); return complete(h, r, m) }
  apify.addRun('r1', [post('101')])
  gemini.next = { status: 'review', decision: { by: 'ia', reason: 'descarte_dudoso' }, images: ['https://x/1.jpg'] }
  await sync('r1')
  assert.equal(store.byFbId('101')?.status, 'needs_manual_review')
  assert.deepEqual([sent[0].decision, sent[0].rescued_images], [{ by: 'ia', reason: 'descarte_dudoso', version: 2 }, ['https://x/1.jpg']])

  const claim = store.claim.bind(store)
  store.claim = async (...a) => (await claim(...a)).map((c) => ({ ...c, decision: { recovered: true, forced: true }, rescued_images: ['https://x/1.jpg'] }))
  ;(store.byFbId('101') as { status: string }).status = 'pending'
  apify.addRun('r2', [])
  await sync('r2')
  assert.deepEqual(gemini.contexts, [{ recovered: true, forced: true, images: ['https://x/1.jpg'] }])
})

test('compartidas sin comentario: se identifican por el original y no cambia el hash de lo ya procesado', () => {
  const share = (id: string): ScrapedPost => ({ ...post(id), text: '', sharedPost: { url: 'https://www.facebook.com/x/posts/9?__cft__=abc', text: 'Casa en renta' } })
  assert.ok(computeFingerprint(share('1')))
  assert.equal(computeFingerprint(share('1')), computeFingerprint(share('2')))
  assert.equal(computeContentHash(post('1')), computeContentHash({ ...post('1'), sharedPost: { text: 'otra cosa' } }))
})
