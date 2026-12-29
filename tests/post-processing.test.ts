// De la publicación al borrador: qué se guarda, qué se descarta y qué decide una persona.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { processApifyPosts, type ApifyPost, type PostContext, type PostOutcome } from '../lib/apify-processing.ts'
import { createClassifier, secondsUntilPacificMidnight, toListing, type FetchedImage, type GeminiQuota, type ParsedListing } from '../lib/apify-sync/gemini.ts'
import { memoryAdmin, type Row } from './helpers/memory-admin.ts'

const now = Date.now()
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString()
const free: GeminiQuota = { take: async () => ({ ok: true }), pause: async (s) => s ?? 120, succeeded: async () => undefined }
const answer = (o: Partial<ParsedListing> = {}): ParsedListing => ({ ignore: false, reason: null, confidence: 0.9, type: 'PROPERTY', title: 'Casa en renta', price: null, zone: null, AC_type: null, bedrooms: null, bathrooms: null, allowsPets: null, phone: null, ...o })
const IGNORE = answer({ ignore: true, reason: 'sin_relacion' })

const images = new Map<string, FetchedImage>()
async function photo(name: string, seed: number): Promise<string> {
  const px = Buffer.alloc(72 * 64)
  for (let i = 0; i < px.length; i++) px[i] = 127 + 120 * Math.sin((i % 72) * seed / 11) * Math.cos(Math.floor(i / 72) * seed / 5)
  const url = `https://fb.test/${name}.jpg`
  images.set(url, { buffer: await sharp(px, { raw: { width: 72, height: 64, channels: 1 } }).jpeg().toBuffer(), mimeType: 'image/jpeg' })
  return url
}
const [P1, P2, P3, P4] = await Promise.all([photo('1', 1), photo('2', 2.3), photo('3', 3.7), photo('4', 5.1)])
const attach = (...urls: string[]) => urls.map((thumbnail) => ({ thumbnail }))

async function run(posts: ApifyPost[], reply: ParsedListing | ((p: number) => ParsedListing), opts: { seed?: Row[]; contexts?: Map<ApifyPost, PostContext>; admin?: ReturnType<typeof memoryAdmin> } = {}) {
  const db = opts.admin ?? memoryAdmin({ properties: opts.seed })
  let calls = 0
  const { outcomes } = await processApifyPosts(posts, db.admin, 'k', free, {
    contexts: opts.contexts,
    sourceKeys: new Map(posts.map((p, i) => [p, p.url ?? `k${i}`])),
    fetchImage: async (u) => images.get(u) ?? images.get(db.admin && u.replace(/.*#/, '')) ?? null,
    classifier: { classify: async () => (typeof reply === 'function' ? reply(calls++) : (calls++, reply)), requests: () => calls },
  })
  return { ...db, calls, results: posts.map((p) => outcomes.get(p) as PostOutcome) }
}
const existing = (o: Row = {}): Row => ({ id: 'old', description: 'Se renta departamento amueblado cerca de garita, dos recámaras, cocina equipada y estacionamiento', whatsapp: '6865550101', price: 12500, zone: 'Nueva Esperanza', bedrooms: 2, images: [], image_phashes: null, needs_review: false, status: 'Disponible', created_at: ago(2), posted_at: ago(2), renewed_at: null, ...o })

test('la ficha sin texto se guarda con sus datos aunque la IA no los repita', async () => {
  const { tables, results } = await run([{ text: '', title: '3 beds · 2 bath · House', price: 'MX$16,500', location: 'Mexicali, BC', attachments: attach(P1, P2), time: ago(0) }], answer())
  assert.equal(results[0].status, 'saved')
  const [p] = tables.properties
  assert.deepEqual([p.price, p.bedrooms, p.bathrooms, p.needs_review, p.import_flags, (p.images as string[]).length, p.description], [16500, 3, 2, true, [], 2, null])
})

test('dos fichas idénticas sin texto son dos propiedades, no una repetida', async () => {
  const post = (url: string, ph: string): ApifyPost => ({ url, text: '', title: '3 beds · 2 bath · House', price: 'MX$16,500', attachments: attach(ph), time: ago(0) })
  const { tables } = await run([post('a', P1), post('b', P2)], answer())
  assert.equal(tables.properties.length, 2)
})

test('la compartida guarda el anuncio original y avisa si es vieja', async () => {
  const { tables } = await run([{ text: '', time: ago(0), sharedPost: { text: 'Casa en renta en Vistas del Prado, informes 686 555 0101', time: ago(45), url: 'https://x', media: attach(P1) } }], answer({ price: 9000 }))
  const [p] = tables.properties
  assert.deepEqual([p.whatsapp, p.description, p.import_flags], ['6865550101', 'Casa en renta en Vistas del Prado, informes 686 555 0101', ['posible_vencida']])
})

test('un "no" de la IA contra los datos va a la bandeja con sus fotos; uno razonable se descarta', async () => {
  const doubtful = await run([{ text: 'Se renta casa en el Centro, depósito y mes', attachments: attach(P1, P2), time: ago(0) }], IGNORE)
  const [r] = doubtful.results
  assert.equal(r.status, 'review')
  assert.equal(r.status === 'review' && r.decision.reason, 'descarte_dudoso')
  assert.equal(r.status === 'review' && r.images.length, 2)
  assert.equal(doubtful.tables.properties.length, 0)
  const plain = await run([{ text: 'Rento local comercial, 30 metros', attachments: attach(P1) }], answer({ ignore: true, reason: 'local_comercial' }))
  assert.deepEqual(plain.results[0], { status: 'ignored', decision: { by: 'ia', reason: 'local_comercial', confidence: 0.9 } })
  assert.equal(plain.stored.size, 0)
})

test('si el operador dice que es una renta se guarda, con las fotos ya rescatadas', async () => {
  const post: ApifyPost = { text: 'Casa disponible', time: ago(20), attachments: attach('https://fb.test/caducada.jpg') }
  const kept = 'https://store.test/property-images/a.jpg'
  const { tables, results } = await run([post], IGNORE, { contexts: new Map([[post, { recovered: true, forced: true, images: [kept] }]]) })
  assert.equal(results[0].status, 'saved')
  assert.deepEqual([tables.properties[0].images, tables.properties[0].import_flags], [[kept], ['recuperada', 'confirmar_vigencia', 'precio_dudoso']])
})

test('lo que no admite duda no gasta IA', async () => {
  const { calls, results } = await run([{ text: 'Motor 2.0', title: '2016 Honda Civic', price: 'MX$90,000' }, { text: 'Vendo casa' }], answer())
  assert.equal(calls, 0)
  assert.deepEqual(results.map((r) => 'decision' in r && r.decision?.reason), ['articulo', 'venta'])
})

test('mismo anunciante, otra propiedad: se guarda', async () => {
  const { tables, results } = await run([{ text: 'Casa en Villafontana', time: ago(0), attachments: attach(P3) }], answer({ price: 12500, zone: 'Villafontana', phone: '686 555 0101' }), { seed: [existing()] })
  assert.equal(results[0].status, 'saved')
  assert.equal(tables.properties[1].possible_duplicate_of, null)
})

test('coinciden teléfono, precio y zona: se guarda avisando, no se descarta', async () => {
  const { tables } = await run([{ text: 'Se renta departamento $12,500', time: ago(0), attachments: attach(P3) }], answer({ price: 12500, zone: 'Nueva Esperanza', phone: '6865550101' }), { seed: [existing()] })
  assert.equal(tables.properties[1].possible_duplicate_of, 'old')
  assert.deepEqual(tables.properties[1].import_flags, ['posible_repetida'])
})

test('mismas fotos y datos: repetida si la anterior sigue visible; si venció, vuelve con aviso', async () => {
  const post: ApifyPost = { text: 'Otra redacción del mismo depa', time: ago(0), attachments: attach(P1, P2) }
  const reply = answer({ price: 12500, zone: 'Nueva Esperanza' })
  // La anterior no tenía huellas: se calculan de sus fotos guardadas y se conservan.
  const current = await run([post], reply, { seed: [existing({ images: [P1, P2, P4] })] })
  assert.equal(current.results[0].status, 'duplicate')
  assert.equal((current.tables.properties[0].image_phashes as string[]).length, 3)
  assert.equal(current.stored.size, 0, 'no guarda fotos de una repetida')
  const expired = await run([post], reply, { seed: [existing({ images: [P1, P2], posted_at: ago(120), created_at: ago(120) })] })
  assert.equal(expired.results[0].status, 'saved')
  assert.deepEqual(expired.tables.properties[1].import_flags, ['posible_repetida'])
})

test('mismo texto que un anuncio vencido: se propone reactivarlo en vez de perderlo', async () => {
  const old = existing({ posted_at: ago(90), created_at: ago(90) })
  const { results, calls } = await run([{ text: old.description as string, time: ago(0) }], answer(), { seed: [old] })
  assert.equal(calls, 0)
  assert.deepEqual(results[0], { status: 'review', decision: { by: 'regla', reason: 'republicada', detail: 'mismo texto', property_id: 'old' }, images: [] })
  const visible = await run([{ text: old.description as string, time: ago(0) }], answer(), { seed: [existing()] })
  assert.equal(visible.results[0].status, 'duplicate')
})

test('dos copias en la misma tanda no se guardan dos veces', async () => {
  const copy = (url: string, text: string): ApifyPost => ({ url, text, time: ago(0), attachments: attach(P1, P2) })
  const { tables, results } = await run([copy('a', 'Rento casa amueblada'), copy('b', 'Casa amueblada en renta'), copy('c', 'Rento casa amueblada')], answer({ price: 9000 }))
  assert.equal(tables.properties.length, 1)
  assert.deepEqual(results.map((r) => r.status).sort(), ['deferred', 'duplicate', 'saved'])
})

test('avisa si el precio de la ficha y el del texto no coinciden', async () => {
  const { tables } = await run([{ text: 'Rento casa $6,500 mensuales', title: '2 beds · 1 bath · House', price: 'MX$650,000', time: ago(0), attachments: attach(P1) }], answer({ price: 6500 }))
  assert.deepEqual([tables.properties[0].price, tables.properties[0].import_flags], [6500, ['precio_dudoso']])
})

// --- Gemini ---
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const good = { candidates: [{ content: { parts: [{ text: JSON.stringify({ ignore: false, type: 'PROPERTY', title: 'Casa', price: 9000 }) }] } }] }
const classifierWith = (responses: Response[], quota: Partial<GeminiQuota> = {}) => {
  const paused: Array<number | null> = []; let calls = 0
  const c = createClassifier('k', { ...free, pause: async (s) => { paused.push(s); return s ?? 120 }, ...quota }, { intervalMs: 0, fetchImpl: (async () => { calls++; return responses.shift() as Response }) as typeof fetch })
  return { c, paused, calls: () => calls }
}
const posts = (n: number): ApifyPost[] => Array.from({ length: n }, (_, i) => ({ url: `s${i}`, text: `Rento casa número ${i}` }))

test('saturación: se detiene toda la tanda y nadie pierde un intento', async () => {
  const { c, calls, paused } = classifierWith(Array.from({ length: 6 }, () => reply(503, { error: { message: 'high demand' } })))
  const list = posts(6)
  const { outcomes } = await processApifyPosts(list, memoryAdmin().admin, 'k', free, { classifier: c, fetchImage: async () => null })
  assert.deepEqual(new Set(list.map((p) => outcomes.get(p)?.status)), new Set(['saturated']))
  assert.ok(calls() <= 3, 'solo las que ya estaban en curso')
  assert.deepEqual(paused, [null], 'cuenta como una sola saturación')
})

test('Gemini saturado: las fotos de lo que parece renta se guardan antes de que caduquen', async () => {
  const { c } = classifierWith(Array.from({ length: 3 }, () => reply(503, {})))
  const db = memoryAdmin()
  const rental: ApifyPost = { url: 'r', text: 'Se renta casa en el Centro, depósito y mes', attachments: attach(P1, P2) }
  const other: ApifyPost = { url: 'o', text: 'Curso de repostería', attachments: attach(P3) }
  const kept: ApifyPost = { url: 'k', text: 'Se renta departamento, depósito y mes', attachments: attach(P4) }
  const { outcomes } = await processApifyPosts([rental, other, kept], db.admin, 'k', free, {
    classifier: c, fetchImage: async (u) => images.get(u) ?? null, contexts: new Map([[kept, { images: ['https://store.test/property-images/ya.jpg'] }]]),
  })
  const saved = (p: ApifyPost) => { const o = outcomes.get(p); return o?.status === 'saturated' ? (o.images?.length ?? 0) : -1 }
  assert.deepEqual([saved(rental), saved(other), saved(kept)], [2, 0, 0], 'solo rentas, y una sola vez')
  assert.equal(db.stored.size, 2)
})

test('si al final no se importa, sus fotos apartadas se borran', async () => {
  const post: ApifyPost = { url: 'x', text: 'Rento local comercial', attachments: attach(P1) }
  const db = memoryAdmin()
  db.stored.add('a.jpg')
  await run([post], IGNORE, { admin: db, contexts: new Map([[post, { images: ['https://store.test/property-images/a.jpg'] }]]) })
  assert.equal(db.stored.size, 0)
})

test('límite por minuto y por día: espera lo que toca', async () => {
  const minute = classifierWith([reply(429, { error: { details: [{ retryDelay: '48.8s' }] } })])
  await assert.rejects(minute.c.classify({} as never, []), { retryInSeconds: 49 })
  assert.deepEqual(minute.paused, [49])
  const day = classifierWith([reply(429, { error: { details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } })])
  await assert.rejects(day.c.classify({} as never, []), (e: { retryInSeconds: number }) => e.retryInSeconds > 600)
  assert.equal(secondsUntilPacificMidnight(Date.parse('2026-12-29T07:00:00Z')), 3600 + 600)
  const own = classifierWith([], { take: async () => ({ ok: false, why: 'limite_diario', waitSeconds: 5000 }) })
  await assert.rejects(own.c.classify({} as never, []), { retryInSeconds: 5000 })
  assert.equal(own.calls(), 0)
})

test('una respuesta inválida de la IA es un error, nunca un descarte', async () => {
  for (const raw of [null, [], {}, { ignore: 'false' }, { ignore: false }, { ignore: false, type: 'OTRO' }]) assert.throws(() => toListing(raw))
  assert.deepEqual([toListing({ ignore: false, type: 'DEMAND', price: 'x', title: 5 }).price, toListing({ ignore: false, type: 'DEMAND', price: 'x', title: 5 }).title], [null, null])
  const { c } = classifierWith([reply(200, good)])
  assert.equal((await c.classify({ body: 'x' } as never, []))?.price, 9000)
})
