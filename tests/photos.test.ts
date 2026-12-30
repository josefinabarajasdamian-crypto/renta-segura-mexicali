// Huellas de fotos: una vez por foto, para cualquier vía de entrada, sin detener nada si falla.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { processApifyPosts, type ApifyPost, type PostContext } from '../lib/apify-processing.ts'
import { perceptualHash, readFingerprint } from '../lib/apify-sync/image-hash.ts'
import type { FetchedImage, GeminiQuota, ParsedListing } from '../lib/apify-sync/gemini.ts'
import { SaturatedError } from '../lib/apify-sync/gemini.ts'
import { compareWaiting } from '../lib/photos/compare.ts'
import { processPhotoQueue, registerPhotos, storedHashes } from '../lib/photos/fingerprints.ts'
import { memoryAdmin, type Row } from './helpers/memory-admin.ts'

const make = (seed: number, size = 200, quality = 90) => {
  const px = Buffer.alloc(72 * 64)
  for (let i = 0; i < px.length; i++) px[i] = 127 + 120 * Math.sin((i % 72) * seed / 11) * Math.cos(Math.floor(i / 72) * seed / 5)
  return sharp(px, { raw: { width: 72, height: 64, channels: 1 } }).resize(size, size).jpeg({ quality }).toBuffer()
}
const files: Record<string, Buffer> = {
  'https://s/a': await make(1), 'https://s/a-chica': await make(1, 120, 60), 'https://s/b': await make(2.3), 'https://s/c': await make(3.7), 'https://s/d': await make(5.1),
  'https://s/lisa': await sharp({ create: { width: 50, height: 50, channels: 3, background: '#fff' } }).jpeg().toBuffer(), 'https://s/rota': Buffer.from('no es una imagen'),
}
function fetcher() {
  const seen: string[] = []
  const get = async (u: string): Promise<FetchedImage | null> => { seen.push(u); return files[u] ? { buffer: Buffer.from(files[u]), mimeType: 'image/jpeg' } : null }
  return { get, seen }
}
const property = (o: Row): Row => ({ source: 'captura_facebook', status: 'Disponible', needs_review: false, image_phashes: [], photos_state: 'pendiente', import_flags: [], possible_duplicate_of: null, bedrooms: null, description: null, whatsapp: '', price: null, zone: null, posted_at: null, renewed_at: null, images: [], created_at: '2026-12-01T00:00:00Z', ...o })
const soon = () => Date.now() + 20_000
const find = (t: { properties: Row[] }, id: string) => t.properties.find((p) => p.id === id) as Row

test('distingue una foto lisa de una ilegible', async () => {
  assert.match((await readFingerprint(files['https://s/a'])) as string, /^[0-9a-f]{16}$/)
  assert.equal(await readFingerprint(files['https://s/lisa']), null)
  await assert.rejects(readFingerprint(files['https://s/rota']))
  assert.equal(await perceptualHash(files['https://s/rota']), null)
})

test('la cola calcula cada foto una vez y una que falla no detiene a las demás', async () => {
  const { admin, tables, prints } = memoryAdmin({ properties: [property({ id: 'p', images: ['https://s/a', 'https://s/rota', 'https://s/caida', 'https://s/lisa', 'https://s/b'] }), property({ id: 'q', images: ['https://s/a'] })] })
  const f = fetcher()
  assert.deepEqual(await processPhotoQueue(admin, soon(), f.get), { done: 3, failed: 2 })
  assert.deepEqual(f.seen.length, 5, 'la foto compartida se descarga una vez')
  assert.equal((find(tables, 'p').image_phashes as string[]).length, 2)
  assert.equal(find(tables, 'p').photos_state, 'pendiente', 'le faltan dos')
  assert.equal(find(tables, 'q').photos_state, 'por_comparar')
  assert.deepEqual([prints.get('https://s/rota')?.status, prints.get('https://s/caida')?.error], ['pendiente', 'no se pudo descargar'])
})

test('al cambiar fotos solo se procesan las nuevas', async () => {
  const { admin, tables } = memoryAdmin({ properties: [property({ id: 'p', images: ['https://s/a', 'https://s/b'] })] })
  await processPhotoQueue(admin, soon(), fetcher().get)
  const [a, b] = find(tables, 'p').image_phashes as string[]
  Object.assign(find(tables, 'p'), { images: ['https://s/c', 'https://s/a'], photos_state: 'pendiente' })
  const f = fetcher()
  await processPhotoQueue(admin, soon(), f.get)
  assert.deepEqual(f.seen, ['https://s/c'])
  const now = find(tables, 'p').image_phashes as string[]
  assert.equal(now[1], a, 'conserva la que sigue')
  assert.ok(!now.includes(b), 'y suelta la que se quitó')
})

test('solo se descargan fotos del almacén propio', async () => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://s'
  try {
    const { admin } = memoryAdmin({ properties: [property({ id: 'p', images: ['https://ajeno.test/x', 'https://s/a'] })] })
    const f = fetcher()
    assert.deepEqual(await processPhotoQueue(admin, soon(), f.get), { done: 1, failed: 1 })
    assert.deepEqual(f.seen, ['https://s/a'])
  } finally { delete process.env.NEXT_PUBLIC_SUPABASE_URL }
})

test('compara con todo el catálogo: señala el borrador, no toca lo publicado ni borra', async () => {
  const { admin, tables } = memoryAdmin({ properties: [
    property({ id: 'vieja', images: ['https://s/a', 'https://s/b'], price: 9000, zone: 'Centro' }),
    // Otro teléfono y otro precio: antes ni siquiera se llegaba a comparar.
    property({ id: 'borrador', needs_review: true, images: ['https://s/a-chica', 'https://s/b'], price: 9900, zone: 'Centro', whatsapp: '6865550101', created_at: '2026-12-02T00:00:00Z' }),
    property({ id: 'manual', images: ['https://s/b', 'https://s/a'], price: 9000, zone: 'Centro', created_at: '2026-12-03T00:00:00Z' }),
    property({ id: 'distinta', images: ['https://s/c', 'https://s/d'], price: 9000, zone: 'Centro', created_at: '2026-12-04T00:00:00Z' }),
  ] })
  await processPhotoQueue(admin, soon(), fetcher().get)
  assert.deepEqual(await compareWaiting(admin, soon(), fetcher().get), { compared: 4, duplicates: 2 })
  assert.deepEqual([find(tables, 'borrador').import_flags, find(tables, 'borrador').possible_duplicate_of, find(tables, 'borrador').needs_review], [['posible_repetida'], 'vieja', true])
  assert.deepEqual([find(tables, 'manual').import_flags, find(tables, 'manual').possible_duplicate_of, find(tables, 'manual').needs_review], [[], 'vieja', false])
  assert.deepEqual([find(tables, 'vieja').possible_duplicate_of, find(tables, 'distinta').possible_duplicate_of, tables.properties.length], [null, null, 4])
  assert.deepEqual(await compareWaiting(admin, soon()), { compared: 0, duplicates: 0 }, 'cada una se compara una vez')
})

test('una comparación que falla se reintenta y las demás siguen', async () => {
  const db = memoryAdmin({ properties: [property({ id: 'p', images: ['https://s/a'] })] })
  await processPhotoQueue(db.admin, soon(), fetcher().get)
  db.failing.add('finish_photo_check')
  assert.deepEqual(await compareWaiting(db.admin, soon()), { compared: 0, duplicates: 0 })
  assert.equal(find(db.tables, 'p').photos_state, 'por_comparar')
})

test('las conocidas se leen del registro; anotar nunca detiene a quien guarda', async () => {
  const db = memoryAdmin()
  const image = { buffer: Buffer.from(files['https://s/a']), mimeType: 'image/jpeg' }
  await registerPhotos(db.admin, [{ url: 'https://s/a', image }])
  const f = fetcher()
  const [a] = await storedHashes(db.admin, ['https://s/a', 'https://s/rota'], f.get)
  assert.equal(a, await readFingerprint(files['https://s/a']))
  assert.deepEqual(f.seen, ['https://s/rota'])
  db.failing.add('save_image_fingerprints')
  await registerPhotos(db.admin, [{ url: 'https://s/b', image }])
})

// --- Importación y recuperación ---
const free: GeminiQuota = { take: async () => ({ ok: true }), pause: async (s) => s ?? 120, succeeded: async () => undefined }
const reply: ParsedListing = { ignore: false, reason: null, confidence: 0.9, type: 'PROPERTY', title: 'Casa en renta', price: 9000, zone: 'Centro', AC_type: null, bedrooms: null, bathrooms: null, allowsPets: null, phone: null }
const post: ApifyPost = { url: 'x', text: 'Se renta casa en el Centro, $9,000 al mes, depósito', time: new Date().toISOString(), attachments: [{ thumbnail: 'https://s/a' }, { thumbnail: 'https://s/b' }] }
const run = (db: ReturnType<typeof memoryAdmin>, f: ReturnType<typeof fetcher>, classify: () => Promise<ParsedListing>, context?: PostContext) =>
  processApifyPosts([post], db.admin, 'k', free, { contexts: context && new Map([[post, context]]), sourceKeys: new Map([[post, 'k']]), fetchImage: f.get, classifier: { classify, requests: () => 1 } })

test('al importar, la propiedad nace con sus huellas y sin nada en cola', async () => {
  const db = memoryAdmin()
  await run(db, fetcher(), async () => reply)
  const [p] = db.tables.properties
  assert.equal((p.image_phashes as string[]).length, 2)
  assert.deepEqual((p.images as string[]).map((u) => db.prints.get(u)?.status), ['lista', 'lista'])
  assert.equal(p.photos_state, 'lista')
})

test('si el registro falla al importar, la propiedad se guarda y sus fotos quedan en cola', async () => {
  const db = memoryAdmin()
  db.failing.add('save_image_fingerprints'); db.failing.add('similar_photo_properties')
  await run(db, fetcher(), async () => reply)
  assert.equal(db.tables.properties.length, 1)
  assert.equal(db.tables.properties[0].photos_state, 'pendiente')
})

test('una recuperada usa las huellas calculadas al apartar sus fotos', async () => {
  const db = memoryAdmin()
  const { outcomes } = await run(db, fetcher(), async () => { throw new SaturatedError('Gemini saturado', 60) })
  const waiting = outcomes.get(post)
  const images = waiting?.status === 'saturated' ? (waiting.images as string[]) : []
  assert.equal(images.length, 2)
  assert.deepEqual(images.map((u) => db.prints.get(u)?.status), ['lista', 'lista'])
  images.forEach((u, i) => { files[u] = files[['https://s/a', 'https://s/b'][i]] })
  const before = db.calls.filter((c) => c.fn === 'save_image_fingerprints').length
  await run(db, fetcher(), async () => reply, { recovered: true, images })
  assert.equal(db.calls.filter((c) => c.fn === 'save_image_fingerprints').slice(before).flatMap((c) => c.args.p_rows as unknown[]).length, 0, 'no se recalcula ninguna')
  assert.deepEqual([(db.tables.properties[0].image_phashes as string[]).length, db.tables.properties[0].import_flags], [2, ['recuperada']])
})
