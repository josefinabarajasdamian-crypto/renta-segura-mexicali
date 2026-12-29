import { test } from 'node:test'
import assert from 'node:assert/strict'
import { measureAccuracy, MIN_SAMPLE, type EventKind, type PublicationEvent } from '../lib/publication/accuracy.ts'
import { evaluateListing, REASONS, type Listing, type Reason } from '../lib/publication/quality.ts'
import { autoPublishReady, MAX_AUTO_PER_RUN, reviewDrafts } from '../lib/publication/service.ts'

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
  assert.equal(run({}, [{ ...lookalike, bedrooms: 4 }]).ready, true)
  assert.equal(run({}, [{ ...lookalike, zone: 'Portales' }]).ready, true)
})

test('LÍMITE CONOCIDO: una fecha vieja impresa en la foto no se detecta sin leer la imagen', () => {
  assert.equal(run({ whatsapp: '', description: 'Se renta casa. 3 recámaras, sala, cocina, comedor, baño y medio. Espacio para 2 vehículos.' }).ready, true)
})

const event = (id: number, property_id: string, kind: EventKind, ready: boolean | null = null, rules_version: number | null = ready === null ? null : 1): PublicationEvent => ({ id, property_id, kind, ready, rules_version })

test('la precisión compara cada decisión con la recomendación anterior a ella', () => {
  const a = measureAccuracy([
    event(1, 'a', 'recomendacion', true), event(2, 'a', 'aprobacion_individual'),
    event(3, 'b', 'recomendacion', false), event(4, 'b', 'recomendacion', true), event(5, 'b', 'descarte'),
    event(6, 'c', 'recomendacion', false), event(7, 'c', 'aprobacion_individual'),
    event(8, 'd', 'recomendacion', true), event(9, 'd', 'aprobacion_bloque'),
    event(10, 'e', 'descarte'), event(11, 'e', 'recomendacion', true),
    event(12, 'f', 'recomendacion', true), event(13, 'f', 'aprobacion_automatica'), event(14, 'f', 'reversion'),
    event(15, 'g', 'aprobacion_sin_origen'), event(16, 'h', 'recomendacion', false), event(17, 'h', 'descarte'),
  ].reverse(), 1)
  assert.deepEqual(a.individual, { compared: 4, right: 1, wrong: 1, missed: 1, precision: 0.5 })
  assert.deepEqual(a.bulk, { compared: 1, right: 1, wrong: 0, missed: 0, precision: 1 })
  assert.deepEqual([a.withoutRecommendation, a.automatic, a.reverted, a.enough], [1, 1, 1, false])
})

test('sin muestra no hay precisión, y las reglas anteriores no cuentan', () => {
  assert.equal(measureAccuracy([], 1).individual.precision, null)
  assert.equal(measureAccuracy([event(1, 'a', 'recomendacion', true, 1), event(2, 'a', 'aprobacion_individual')], 2).individual.precision, null)
  const many = Array.from({ length: MIN_SAMPLE }, (_, i) => [event(i * 2, `p${i}`, 'recomendacion', true), event(i * 2 + 1, `p${i}`, 'aprobacion_individual')]).flat()
  assert.equal(measureAccuracy(many, 1).enough, true)
  assert.equal(measureAccuracy(many.map((e) => (e.kind === 'aprobacion_individual' ? { ...e, kind: 'aprobacion_bloque' as const } : e)), 1).enough, false, 'aprobar en bloque no es haberla visto')
})

type Call = { fn: string; args: Record<string, unknown> }
function fakeAdmin(properties: unknown[], enabled: boolean, events: PublicationEvent[] = []) {
  const calls: Call[] = []
  const tables: Record<string, unknown[]> = { properties, publication_events: events }
  const client = {
    from: (table: string) => ({
      select: () => ({
        maybeSingle: async () => ({ data: { auto_enabled: enabled, min_score: 80 }, error: null }),
        order: () => ({ range: async (a: number, b: number) => ({ data: tables[table].slice(a, b + 1), error: null }) }),
      }),
    }),
    rpc: async (fn: string, args: Record<string, unknown> = {}) => { calls.push({ fn, args }); return { data: fn === 'auto_publish_property' ? true : fn === 'auto_publication_blocker' ? 'piloto' : 0, error: null } },
  }
  return { client: client as never, calls }
}
const fresh = (id: string, over = {}) => ({ ...good, id, zone: `Colonia ${id}`, whatsapp: '', price: 3000 + Number(id.slice(1)) * 500, posted_at: new Date().toISOString(), created_at: new Date().toISOString(), image_phashes: null, images: [], description: `Texto propio ${id}`, needs_review: true, source: 'apify_facebook', ...over })

test('simular anota la recomendación y nunca publica', async () => {
  const draft = { ...good, posted_at: new Date().toISOString(), needs_review: true, source: 'apify_facebook' }
  const { client, calls } = fakeAdmin([draft, fresh('p1')], true)
  const r = await reviewDrafts(client)
  assert.deepEqual([r.ready.map((i) => i.id), r.exceptions.map((i) => i.id)], [['a'], ['p1']])
  assert.deepEqual(calls.map((c) => c.fn), ['record_recommendations', 'auto_publication_blocker'])
  const look = fakeAdmin([draft], false)
  await reviewDrafts(look.client, { record: false })
  assert.deepEqual(look.calls.map((c) => c.fn), ['auto_publication_blocker'], 'en vista previa no escribe')
})

test('apagada no evalúa ni escribe; encendida respeta el tope', async () => {
  const drafts = Array.from({ length: MAX_AUTO_PER_RUN + 5 }, (_, i) => ({ ...good, id: `x${i}`, zone: `Barrio${i} Norte`, whatsapp: '', price: 5000 + i * 700, description: `${good.description} ${'abcdefghijklmnopqrst'[i].repeat(5)}`, image_phashes: [`${(i + 1).toString(16).repeat(16).slice(0, 16)}`, `${((i * 7 + 3) % 16).toString(16)}${(i % 16).toString(16)}`.repeat(8)], posted_at: new Date().toISOString(), needs_review: true, source: 'apify_facebook' }))
  const off = fakeAdmin(drafts, false)
  assert.equal(await autoPublishReady(off.client), 0)
  assert.equal(off.calls.length, 0)
  const on = fakeAdmin([...drafts, fresh('p1')], true)
  const ready = (await reviewDrafts(fakeAdmin(drafts, true).client)).ready.length
  const published = await autoPublishReady(on.client)
  assert.equal(published, Math.min(MAX_AUTO_PER_RUN, ready))
  assert.ok(published > 0)
  assert.ok(on.calls.every((c) => c.args.p_id !== 'p1'))
})

test('lee más de 1000 propiedades: la repetida puede estar al final', async () => {
  const draft = { ...good, posted_at: new Date().toISOString(), needs_review: true, source: 'apify_facebook' }
  const filler = Array.from({ length: 1005 }, (_, i) => ({ ...fresh(`p${i}`), needs_review: false }))
  const r = await reviewDrafts(fakeAdmin([draft, ...filler, { ...draft, id: 'gemela', needs_review: false }], false).client)
  assert.equal(r.exceptions.find((i) => i.id === 'a')?.twin, 'gemela')
})
