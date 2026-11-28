// Pruebas del motor incremental (sin red ni node_modules).
// Ejecutar: node --test tests/   (Node >= 22.18; type stripping nativo)
// El store en memoria replica la semántica de las funciones SQL de
// supabase/migrations/20261128_apify_incremental_sync.sql, que a su vez se
// prueban contra Postgres real en tests/sql/run_sql_tests.sh.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_SYNC_CONFIG,
  canonicalizeFacebookUrl,
  computeContentHash,
  computeFingerprint,
  extractFacebookPostId,
  runIncrementalSync,
  type ApifyRunInfo,
  type ApifySource,
  type ClaimedPost,
  type Completion,
  type GroupProgress,
  type IngestRow,
  type PostProcessor,
  type ProcessOutcome,
  type RunStats,
  type ScrapedPost,
  type SyncConfig,
  type SyncStore,
} from '../lib/apify-sync/core.ts'

const tick = () => new Promise((r) => setImmediate(r))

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
}

class MemoryStore implements SyncStore {
  runs = new Map<string, { id: string; status: string; started: number; deliveries: number; stats?: RunStats }>()
  posts = new Map<string, Row>()
  checkpoints = new Map<string, GroupProgress & { status: string; errors: number; last_success: number | null }>()
  lock: { holder: string; expires: number } | null = null
  targets = new Map<string, 'review' | 'approved'>()
  importRequests = new Map<string, { id: string; toDate: string | null }>()
  failures: Partial<Record<keyof SyncStore, number>> = {}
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
    if (r.status === 'running' && Date.now() - r.started < 180_000) return { runId: r.id, proceed: false, reason: 'in_progress' }
    r.status = 'running'
    r.started = Date.now()
    return { runId: r.id, proceed: true, reason: 'retry' }
  }
  async findImportRequest(apifyRunId: string) {
    await this.maybeFail('findImportRequest')
    return this.importRequests.get(apifyRunId) ?? null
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
          ...row,
          dedup_key: key,
          id: `p-${++this.seq}`,
          status: 'pending',
          is_update: false,
          attempts: 0,
          next_attempt_at: null,
          claimed_by: null,
          claimed_at: null,
          target_table: null,
          target_id: null,
          duplicate_of: null,
        })
        out.push({ dedup_key: key, action: 'new' })
      } else if (cur.content_hash !== row.content_hash) {
        Object.assign(cur, {
          raw: row.raw,
          fingerprint: row.fingerprint,
          content_hash: row.content_hash,
          is_update: cur.target_id != null,
          status: cur.status === 'processing' ? 'processing' : 'pending',
          attempts: 0,
          next_attempt_at: null,
        })
        out.push({ dedup_key: key, action: 'updated' })
      } else out.push({ dedup_key: key, action: 'unchanged' })
    }
    return out
  }
  async advanceCheckpoints(_runId: string, groups: GroupProgress[]) {
    await this.maybeFail('advanceCheckpoints')
    for (const g of groups) {
      const c = this.checkpoints.get(g.group_key)
      if (!c) {
        this.checkpoints.set(g.group_key, { ...g, status: 'ok', errors: 0, last_success: Date.now() })
        continue
      }
      if (g.newest_post_at && (!c.newest_post_at || g.newest_post_at > c.newest_post_at)) {
        c.newest_post_at = g.newest_post_at
        c.newest_post_id = g.newest_post_id
      }
      Object.assign(c, { status: 'ok', errors: 0, last_success: Date.now() })
    }
  }
  async failCheckpoints(_runId: string, keys: string[] | null) {
    await this.maybeFail('failCheckpoints')
    const targets = keys ?? [...this.checkpoints.keys()]
    for (const k of targets) {
      const c =
        this.checkpoints.get(k) ??
        { group_key: k, group_url: null, group_title: null, newest_post_at: null, newest_post_id: null, status: 'pending', errors: 0, last_success: null }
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
        id: r.id,
        raw: r.raw,
        content_hash: r.content_hash,
        fingerprint: r.fingerprint,
        is_update: r.is_update,
        target_table: r.target_table,
        target_id: r.target_id,
        attempts: r.attempts,
        group_key: r.group_key,
        import_batch_id: r.import_batch_id,
      }),
    )
  }
  async complete(holder: string, results: Completion[], maxAttempts: number) {
    await this.maybeFail('complete')
    for (const res of results) {
      const r = [...this.posts.values()].find((p) => p.id === res.id)
      if (!r || r.claimed_by !== holder) continue
      const same = r.content_hash === res.claimed_hash
      if (!same || res.result === 'deferred') r.status = 'pending'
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
  async countBacklog() {
    await tick()
    return [...this.posts.values()].filter((p) => p.status === 'pending' || p.status === 'processing').length
  }
  async finishRun(runId: string, stats: RunStats) {
    await this.maybeFail('finishRun')
    const r = [...this.runs.values()].find((x) => x.id === runId)
    if (r) {
      r.status = stats.status
      r.stats = stats
    }
  }
  byFbId(id: string) {
    return [...this.posts.values()].find((p) => p.fb_post_id === id)
  }
}

// ------------------------------------------------------------------
// Apify y Gemini simulados
// ------------------------------------------------------------------
class FakeApify implements ApifySource {
  runs = new Map<string, ApifyRunInfo & { items: ScrapedPost[] }>()
  getRunFailures = 0
  datasetCalls = 0
  addRun(id: string, items: ScrapedPost[], status = 'SUCCEEDED') {
    this.runs.set(id, { id, status, actorTaskId: 'task1', defaultDatasetId: `ds-${id}`, items })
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
  async getRunGroupUrls() {
    return ['https://www.facebook.com/groups/rentasmxl', 'https://www.facebook.com/groups/casasmxl']
  }
}

class FakeGemini implements PostProcessor {
  calls: string[] = []
  updates: string[] = []
  failNext = 0
  maxPerRun = Infinity
  async process(
    posts: ScrapedPost[],
    updateTargets: Map<ScrapedPost, { table: 'properties' | 'demands'; id: string }>,
  ) {
    const outcomes = new Map<ScrapedPost, ProcessOutcome>()
    let geminiRequests = 0
    for (const post of posts) {
      await tick()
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
      } else outcomes.set(post, { status: 'saved', table: 'properties', id: `prop-${post.legacyId}` })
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
    time: new Date(Date.now() - (opts.minutesAgo ?? 5) * 60_000).toISOString(),
    text: opts.text ?? `Rento casa en colonia Nueva, 2 recámaras, minisplit, $8,500 al mes. Anuncio ${id}`,
    user: { id: opts.author ?? `user-${id}`, name: 'Juan' },
    groupTitle: group,
    attachments: [{ id: `photo-${id}`, thumbnail: `https://scontent.fbcdn.net/x.jpg?oh=${Math.random()}` }],
    ...opts,
  }
}

function setup() {
  const store = new MemoryStore()
  const apify = new FakeApify()
  const gemini = new FakeGemini()
  let n = 0
  const sync = (runId: string, cfg: Partial<SyncConfig> = {}) =>
    runIncrementalSync(
      { store, apify, processor: gemini, holder: `h-${runId}-${++n}` },
      { apifyRunId: runId, eventType: 'ACTOR.RUN.SUCCEEDED' },
      { ...DEFAULT_SYNC_CONFIG, expectedTaskId: 'task1', processingDeadlineMs: Date.now() + 30_000, ...cfg },
    )
  return { store, apify, gemini, sync }
}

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
  apify.addRun('r1', [post('101')], 'TIMED-OUT')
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

test('9c. corrida de otra Task: se rechaza sin reintentos', async () => {
  const { apify, sync } = setup()
  apify.addRun('r1', [post('101')])
  ;(apify.runs.get('r1') as ApifyRunInfo).actorTaskId = 'ajena'
  const res = await sync('r1')
  assert.equal(res.status, 'failed')
  assert.equal(res.retryable, false)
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
  apify.addRun('r1', [post('101'), post('102')], 'FAILED')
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

test('extracción manual con fecha "Hasta": recorta solo esa corrida', async () => {
  const { store, apify, sync } = setup()
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  store.importRequests.set('manual', { id: 'batch-1', toDate: yesterday })
  apify.addRun('manual', [post('101', { minutesAgo: 5 }), post('090', { minutesAgo: 60 * 48 })])
  const m = await sync('manual')
  assert.equal(m.posts_discarded, 1)
  assert.equal(store.byFbId('090')?.import_batch_id, 'batch-1')
  // Una corrida programada posterior NO hereda ese recorte (bug anterior).
  apify.addRun('sched', [post('101', { minutesAgo: 5 })])
  const s = await sync('sched')
  assert.equal(s.posts_new, 1)
  assert.equal(s.posts_discarded, 0)
})
