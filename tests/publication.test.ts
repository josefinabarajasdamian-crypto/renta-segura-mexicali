import { test } from 'node:test'
import assert from 'node:assert/strict'
import { evaluateListing, REASONS, RULES_VERSION, type Listing, type Reason } from '../lib/publication/quality.ts'
import { asImported, evaluateAsImported, type ImportedPost } from '../lib/publication/history.ts'
import { afterClassification, CARDS_PER_BATCH, MAX_AUTO_PER_RUN, reviewDrafts, saveEvaluations } from '../lib/publication/service.ts'

const NOW = Date.parse('2026-12-29T18:00:00Z')
const ago = (days: number) => new Date(NOW - days * 86_400_000).toISOString()
const HASHES = ['0f0f0f0f0f0f0f0f', 'ff00ff00ff00ff00', '123456789abcdef0', '00000000ffffffff']
const good: Listing = {
  id: 'a', title: 'Casa en renta en Las Palmas', price: 12000, zone: 'Las Palmas', bedrooms: 2, whatsapp: '6865550101',
  description: 'Casa en renta con dos recámaras, baño completo, cocina equipada, minisplits, cochera para dos autos y patio trasero amplio. Cerca de escuelas y plazas comerciales. Incluye mantenimiento.',
  images: ['1', '2', '3', '4'], image_phashes: HASHES, posted_at: ago(1), import_flags: [], source_url: 'https://www.facebook.com/groups/1/permalink/2/',
  status: 'Disponible', created_at: ago(1), renewed_at: null,
}
const run = (over: Partial<Listing> = {}, catalog: Listing[] = []) => { const p = { ...good, ...over }; return evaluateListing(p, [p, ...catalog], { now: NOW }) }
const only = (over: Partial<Listing>, reason: Reason, catalog: Listing[] = []) => {
  const e = run(over, catalog)
  assert.equal(e.ready, false, reason)
  assert.ok(e.reasons.includes(reason), `${reason}: ${e.reasons}`)
}

test('una propiedad reciente y completa queda lista, con su puntuación explicada', () => {
  const e = run()
  assert.deepEqual([e.ready, e.score, e.reasons], [true, 100, []])
  assert.equal(e.checks.reduce((s, c) => s + c.max, 0), 100)
  assert.ok(e.checks.every((c) => c.detail))
})

test('contactar por Facebook basta; sin ningún contacto, no', () => {
  assert.equal(run({ whatsapp: '' }).ready, true)
  only({ whatsapp: '', source_url: null }, 'sin_contacto')
  only({ whatsapp: '123', source_url: 'https://facebook.com.estafa.mx/x' }, 'sin_contacto')
})

test('cada condición que exige revisión basta por sí sola', () => {
  only({ import_flags: ['recuperada'] }, 'recuperada')
  only({ import_flags: ['revertida'] }, 'revertida')
  only({ import_flags: ['posible_repetida'] }, 'posible_repetida')
  only({ import_flags: ['confirmar_vigencia'] }, 'antigua')
  only({ import_flags: ['precio_dudoso'] }, 'sin_precio')
  only({ posted_at: ago(8) }, 'antigua')
  only({ posted_at: null }, 'antigua')
  only({ price: null }, 'sin_precio')
  only({ price: 400 }, 'precio_fuera_de_rango')
  only({ price: 950_000 }, 'precio_fuera_de_rango')
  only({ zone: 'Mexicali' }, 'ubicacion_generica')
  only({ zone: null }, 'ubicacion_generica')
  only({ images: [], image_phashes: [] }, 'sin_fotos')
  only({ image_phashes: null }, 'fotos_sin_comparar')
  only({ photos_state: 'pendiente' }, 'fotos_sin_comparar')
  only({ image_phashes: ['0f0f0f0f0f0f0f0f', '0f0f0f0f0f0f0f0e'] }, 'pocas_fotos')
  only({ description: 'Se renta' }, 'descripcion_corta')
  for (const reason of Object.keys(REASONS)) assert.ok(REASONS[reason as Reason])
})

test('el precio por persona o habitación lo confirma una persona', () => {
  for (const text of ['$6,000 x estudiante al mes', 'renta de 4500 por persona', 'Busco roomie mujer', 'Busco rommie', 'Casa para compartir', 'Cuesta 3000 por habitación']) only({ description: `${good.description} ${text}` }, 'precio_por_persona')
  for (const text of ['Minisplit en cada cuarto', 'Máximo 4 personas', 'Lavandería compartida', 'Para 1 o 2 personas']) assert.equal(run({ description: `${good.description} ${text}` }).ready, true, text)
})

test('lo que todavía no está o ya no está disponible', () => {
  for (const text of ['Próximamente disponible', 'YA RENTADA', 'Ya se rentó, gracias', 'Apartada']) only({ description: `${good.description} ${text}` }, 'no_disponible')
  for (const text of ['Apártala por WhatsApp', 'Disponible a partir del 5 de enero']) assert.equal(run({ description: `${good.description} ${text}` }).ready, true, text)
})

test('se compara con todo el catálogo', () => {
  const twin = { ...good, id: 'b' }
  assert.equal(run({}, [twin]).twin, 'b')
  only({}, 'posible_repetida', [twin])
  only({}, 'posible_repetida', [{ ...twin, posted_at: ago(90), created_at: ago(90) }])
  const lookalike = { ...good, id: 'c', whatsapp: '', price: 11000, bedrooms: null, description: 'Rento por dos meses', images: [], image_phashes: null }
  only({}, 'parecida_sin_confirmar', [lookalike])
  assert.equal(run({}, [{ ...lookalike, posted_at: ago(90), created_at: ago(90) }]).ready, true, 'una vencida ya no se ve')
  only({}, 'parecida_sin_confirmar', [{ ...lookalike, image_phashes: ['aaaaaaaaaaaaaaaa'], photos_state: 'pendiente' }])
  assert.equal(run({}, [{ ...lookalike, bedrooms: 4 }]).ready, true)
  assert.equal(run({}, [{ ...lookalike, zone: 'Portales' }]).ready, true)
})

test('LÍMITE CONOCIDO: una fecha vieja impresa en la foto no se detecta sin leer la imagen', () => {
  assert.equal(run({ whatsapp: '', description: 'Se renta casa. 3 recámaras, sala, cocina, comedor, baño y medio. Espacio para 2 vehículos.' }).ready, true)
})

type Call = { fn: string; args: Record<string, unknown> }
type Fake = { prints?: unknown[]; enabled?: boolean; events?: unknown[]; staleTimes?: number }
function fakeAdmin(properties: Array<Record<string, unknown>>, { prints = [], enabled = false, events = [], staleTimes = 0 }: Fake = {}) {
  const calls: Call[] = []
  const tables: Record<string, unknown[]> = { image_fingerprints: prints, properties, publication_events: events, publication_checks: properties.map((p) => ({ property_id: p.id, fingerprint: `f-${p.id}` })) }
  const answers: Record<string, () => unknown> = {
    catalog_version: () => `v${calls.length}`,
    record_recommendations: () => (staleTimes-- > 0 ? null : 1),
    publication_accuracy: () => ({}),
    auto_publication_blocker: () => 'piloto',
    auto_publish_property: () => true,
    save_evaluations: () => [{ ready: true, verdict: 'correcta' }, { ready: true, verdict: 'revisar' }, { ready: false, verdict: 'incorrecta' }],
  }
  const client = {
    from: (table: string) => ({
      select: () => ({
        maybeSingle: async () => ({ data: { auto_enabled: enabled, min_score: 80, min_sample: 60, min_precision: '0.95' }, error: null }),
        order: () => ({ range: async (a: number, b: number) => ({ data: tables[table].slice(a, b + 1), error: null }) }),
      }),
    }),
    rpc: async (fn: string, args: Record<string, unknown> = {}) => { calls.push({ fn, args }); return { data: answers[fn](), error: null } },
  }
  return { client: client as never, calls, names: () => calls.map((c) => c.fn) }
}
const today = () => new Date().toISOString()
const draft = (over: Record<string, unknown> = {}) => ({ ...good, posted_at: today(), created_at: today(), needs_review: true, source: 'apify_facebook', ...over })
/** Propiedades completas y claramente distintas entre sí. */
const readyDrafts = (n: number) => Array.from({ length: n }, (_, i) => draft({
  id: `x${String(i).padStart(2, '0')}`, zone: `Barrio${i} Norte`, whatsapp: '', price: 5000 + i * 700, description: `${good.description} ${'abcdefghijklmnopqrstuvwxyz'[i].repeat(5)}`,
  image_phashes: [`${(i + 1).toString(16).repeat(16).slice(0, 16)}`, `${((i * 7 + 3) % 16).toString(16)}${(i % 16).toString(16)}`.repeat(8)],
}))
const doubtfulDrafts = (n: number) => Array.from({ length: n }, (_, i) => draft({ id: `a${String(i).padStart(2, '0')}`, zone: `Colonia${i} Sur`, whatsapp: '', price: 3000 + i * 500, images: [], image_phashes: null, description: `Texto propio número ${i}` }))

test('simular anota la recomendación y nunca publica', async () => {
  const { client, names } = fakeAdmin([draft(), ...doubtfulDrafts(1)], { enabled: true })
  const r = await reviewDrafts(client)
  assert.deepEqual([r.ready.map((i) => i.id), r.exceptions.map((i) => i.id)], [['a'], ['a00']])
  assert.deepEqual(names(), ['catalog_version', 'record_recommendations', 'publication_accuracy', 'auto_publication_blocker'])
  const look = fakeAdmin([draft()])
  assert.deepEqual((await reviewDrafts(look.client, { record: false })).cards, [])
  assert.deepEqual(look.names(), ['publication_accuracy', 'auto_publication_blocker'], 'en vista previa no escribe')
})

test('las tarjetas mezclan recomendadas y dudosas sin decir cuál es cuál', async () => {
  const ready = readyDrafts(8); const doubtful = doubtfulDrafts(9)
  const r = await reviewDrafts(fakeAdmin([...ready, ...doubtful]).client)
  const isReady = new Set(r.ready.map((i) => i.id))
  assert.equal(r.cards.length, CARDS_PER_BATCH)
  assert.equal(r.unevaluated, 17)
  assert.equal(r.cards.filter((c) => isReady.has(c.id)).length, 5)
  for (const secret of ['ready', 'score', 'reasons', 'checks', 'twinTitle', 'import_flags']) assert.ok(!(secret in r.cards[0]), secret)
  assert.deepEqual(r.cards.map((c) => c.id), r.cards.map((c) => c.id).sort(), 'el orden no agrupa por recomendación')
  assert.equal((await reviewDrafts(fakeAdmin(doubtful).client)).cards.length, 9, 'sin recomendadas, se evalúan las dudosas')
  assert.equal((await reviewDrafts(fakeAdmin(readyDrafts(12)).client)).cards.length, 10)
})

test('usa las huellas del registro aunque la propiedad no las tenga todavía', async () => {
  const p = draft({ image_phashes: null })
  const prints = (status: string) => HASHES.map((hash, i) => ({ url: `${i + 1}`, hash: i === 3 && status === 'pendiente' ? null : hash, status: i === 3 ? status : 'lista' }))
  assert.equal((await reviewDrafts(fakeAdmin([p], { prints: prints('lista') }).client)).ready.length, 1)
  assert.deepEqual((await reviewDrafts(fakeAdmin([p], { prints: prints('pendiente') }).client)).exceptions[0].reasons, ['fotos_sin_comparar'])
})

test('lo ya evaluado no se vuelve a pedir, salvo que cambie el anuncio o las reglas', async () => {
  const cards = async (over: Record<string, unknown>) => (await reviewDrafts(fakeAdmin([draft()], { events: [{ id: 1, property_id: 'a', kind: 'evaluacion', fingerprint: 'f-a', rules_version: RULES_VERSION, ...over }] }).client)).cards.length
  assert.equal(await cards({}), 0)
  assert.equal(await cards({ fingerprint: 'otra' }), 1)
  assert.equal(await cards({ rules_version: RULES_VERSION - 1 }), 1)
  assert.equal(await cards({ kind: 'recomendacion' }), 1)
})

test('guardar dice en cuántas coincidió y cuántas cambiaron', async () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ property_id: `${i}`, verdict: 'correcta' as const, fingerprint: 'f' }))
  assert.deepEqual(await saveEvaluations(fakeAdmin([]).client, rows, 'yo', 'b'), { saved: 3, agreed: 2, changed: 1 })
})

test('al terminar de clasificar se anota sola; publicar exige permiso, interruptor y respeta el tope', async () => {
  const drafts = [...readyDrafts(MAX_AUTO_PER_RUN + 3), ...doubtfulDrafts(1)]
  const off = fakeAdmin(drafts)
  assert.equal(await afterClassification(off.client, { publish: true }), 0)
  assert.deepEqual(off.names(), ['catalog_version', 'record_recommendations'])
  const manual = fakeAdmin(drafts, { enabled: true })
  assert.equal(await afterClassification(manual.client), 0, 'solo el reloj publica')
  const on = fakeAdmin(drafts, { enabled: true })
  assert.equal(await afterClassification(on.client, { publish: true }), MAX_AUTO_PER_RUN)
  assert.ok(on.calls.every((c) => c.args.p_id !== 'a00'))
  assert.ok(on.calls.filter((c) => c.fn === 'auto_publish_property').every((c) => c.args.p_rules === RULES_VERSION))
})

test('si el catálogo cambia a media evaluación se repite una vez, y si sigue cambiando no publica', async () => {
  const once = fakeAdmin([draft()], { enabled: true, staleTimes: 1 })
  assert.equal(await afterClassification(once.client, { publish: true }), 1)
  assert.equal(once.names().filter((n) => n === 'record_recommendations').length, 2)
  const always = fakeAdmin([draft()], { enabled: true, staleTimes: 9 })
  assert.equal(await afterClassification(always.client, { publish: true }), 0)
  assert.equal(always.names().filter((n) => n === 'record_recommendations').length, 2)
  assert.deepEqual((await reviewDrafts(fakeAdmin([draft()], { staleTimes: 9 }).client)).cards, [], 'ni pide evaluar algo sin anotar')
})

test('lee más de 1000 propiedades: la repetida puede estar al final', async () => {
  const filler = Array.from({ length: 1005 }, (_, i) => draft({ id: `p${i}`, zone: `Colonia ${i}`, whatsapp: '', price: 3000 + i * 500, images: [], image_phashes: null, description: `Texto propio ${i}`, needs_review: false }))
  const r = await reviewDrafts(fakeAdmin([draft(), ...filler, draft({ id: 'gemela', needs_review: false })]).client)
  assert.equal(r.exceptions.find((i) => i.id === 'a')?.twin, 'gemela')
})

const original = `Casa en renta en Las Palmas con dos recámaras, baño completo, cocina equipada, minisplits, cochera para dos autos y patio trasero amplio. Cerca de escuelas y plazas. Renta $12,000. Informes 686 555 0101`
const post = (over: Partial<ImportedPost> = {}, raw: Record<string, unknown> = {}): ImportedPost => ({
  raw: { text: original, url: 'https://www.facebook.com/groups/1/permalink/2/', attachments: [{ image: { uri: 'https://x/1.jpg' } }], ...raw }, posted_at: '2026-12-09T10:00:00Z', first_seen_at: '2026-12-09T12:00:00Z', recovered: false, ...over,
})
const old = { ...good, posted_at: '2026-12-09T10:00:00Z', created_at: '2026-12-09T12:05:00Z' }
const other = (over: Record<string, unknown> = {}) => ({ ...old, id: 'b', description: original, arrived_at: '2026-12-08T00:00:00Z', ...over })
const past = (p: Partial<Listing> = {}, o: ImportedPost = post(), catalog: ReturnType<typeof other>[] = []) => evaluateAsImported(asImported({ ...old, ...p }, o).listing, o, catalog)

test('el historial se evalúa como el día que llegó', () => {
  assert.equal(evaluateListing(old, [old], { now: NOW }).ready, false, 'hoy ya es antigua')
  assert.equal(past({ import_flags: ['posible_repetida'] }).ready, true, 'los avisos puestos después no cuentan')
  assert.deepEqual(past({}, post({ recovered: true })).reasons, ['recuperada'])
  assert.deepEqual(past({}, post(), [other()]).reasons, ['posible_repetida'])
  assert.equal(past({}, post(), [other({ arrived_at: '2026-12-10T00:00:00Z' })]).ready, true, 'una repetida que llegó después no existía')
  assert.equal(past({}, post(), [other({ arrived_at: '2026-12-09T12:00:00Z' })]).ready, false, 'si llegaron a la vez, ante la duda no se recomienda')
})

test('una corrección posterior no mejora el resultado', () => {
  const lazy = post({}, { text: 'Renta en Las Palmas $12,000' })
  assert.equal(past({}, lazy).ready, false, 'la descripción sale del original, no del borrador')
  assert.deepEqual(past({ title: 'Casa en Las Palmas' }, post({}, { text: `${original} Busco roomie` })).reasons, ['precio_por_persona'], 'limpiar el título no lo esconde')
  const { listing } = asImported({ ...old, whatsapp: '6860000000', bedrooms: 5, status: 'Rentado', renewed_at: '2027-01-01T00:00:00Z' }, post())
  assert.deepEqual([listing.whatsapp, listing.bedrooms, listing.status, listing.renewed_at], ['6865550101', null, 'Disponible', null])
  assert.equal(asImported(old, post()).listing.bedrooms, 2)
})

test('lo que la publicación original no respalda no cuenta para la precisión', () => {
  const why = (p: Partial<Listing>, raw: Record<string, unknown> = {}) => asImported({ ...old, ...p }, post({}, raw)).unusable
  assert.deepEqual(why({}), [])
  assert.deepEqual(why({ images: [] }), ['fotos_perdidas'])
  assert.deepEqual(why({ images: [] }, { attachments: [] }), [], 'llegó sin fotos')
  assert.deepEqual(why({ image_phashes: null }), ['fotos_sin_huella'])
  assert.deepEqual(why({ price: 11000 }), ['precio_sin_respaldo'])
  assert.deepEqual(why({ zone: 'Villafontana' }), ['ubicacion_sin_respaldo'])
  assert.deepEqual(why({ zone: 'Fracc. Las Palmaz' }), [], 'una errata de una letra')
  assert.deepEqual(why({ zone: 'Portales 3' }, { text: `${original} Portales 5` }), ['ubicacion_sin_respaldo'])
  for (const text of ['Las Palmas 12 mil', 'Las Palmas $12,000.00', 'Las Palmas 𝟏𝟐,𝟎𝟎𝟎']) assert.deepEqual(why({}, { text }), [], text)
})
