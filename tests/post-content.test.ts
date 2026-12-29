// Lectura de publicaciones con los formatos reales de Apify. Datos ficticios.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ageFlags, discardWithoutAi, extractPhones, looksLikeRental, parsePrice, promptText, readPost } from '../lib/apify-sync/post-content.ts'
import { planRecovery, recoverable, type StoredPost } from '../lib/apify-sync/reclassify.ts'
import type { ApifyPost } from '../lib/apify-processing.ts'

const photo = (n: number) => ({ id: String(n), thumbnail: `https://img.test/${n}.jpg` })
const listing: ApifyPost = { text: '', title: '3 beds · 2.5 bath · House', price: 'MX$16,500', location: 'Mexicali, BC', attachments: [photo(1), photo(2)] }
const shared: ApifyPost = { text: '', sharedPost: { text: 'Casa en renta en Vistas del Prado, 2 recámaras. Informes 686 555 0101', url: 'https://www.facebook.com/x/posts/1', time: '2026-12-20T00:00:00Z', media: [photo(3)] } }
const decide = (p: ApifyPost) => discardWithoutAi(readPost(p))

test('una ficha de vivienda sin texto se lee completa y no se descarta', () => {
  const c = readPost(listing)
  assert.deepEqual(c.listing, { bedrooms: 3, bathrooms: 2.5, kind: 'House' })
  assert.deepEqual(c.price, { amount: 16500, currency: 'MXN' })
  assert.equal(c.photos.length, 2)
  assert.equal(discardWithoutAi(c), null)
  assert.equal(looksLikeRental(c), true)
  assert.match(promptText(c), /3 beds.*\n.*16500 MXN.*\n.*Mexicali/s)
})

test('una publicación compartida aporta texto, fotos, teléfono y su fecha', () => {
  const c = readPost(shared)
  assert.match(c.body, /Vistas del Prado/)
  assert.deepEqual([c.photos, c.phones, c.sharedAt], [['https://img.test/3.jpg'], ['6865550101'], '2026-12-20T00:00:00Z'])
  assert.equal(looksLikeRental(c), true)
  assert.equal(readPost({ ...shared, text: 'Sigue disponible' }).body.startsWith('Sigue disponible\n\nCasa en renta'), true)
  assert.equal(readPost({ text: shared.sharedPost?.text, sharedPost: shared.sharedPost }).body, shared.sharedPost?.text)
})

test('precios: moneda, relleno y formatos', () => {
  for (const [raw, amount, currency] of [['MX$22,000', 22000, 'MXN'], ['$11,000', 11000, 'USD'], ['DOP25,000', 25000, 'OTRA'], ['MX$8,500.00', 8500, 'MXN'], ['MX$1,250,000', 1250000, 'MXN']] as const) {
    assert.deepEqual(parsePrice(raw), { amount, currency })
  }
  for (const raw of ['MX$1', 'MX$123', 'MX$1,234', 'MX$123,456', 'MX$11,111', 'FREE', '', undefined]) assert.equal(parsePrice(raw), null)
})

test('solo se descarta sin IA lo que no admite duda', () => {
  assert.equal(decide({ text: '' }), 'sin_contenido')
  assert.equal(decide({ text: '', title: "This content isn't available right now", attachments: [photo(1)] }), 'sin_contenido')
  assert.equal(decide({ text: 'Motor 2.0, título en mano', title: '2016 Honda Civic', price: 'MX$125,000' }), 'articulo')
  assert.equal(decide({ text: 'Bonita casa con patio', title: '2 beds · 1 bath · House', price: 'MX$1,850,000' }), 'venta')
  assert.equal(decide({ text: 'Vendo casa en Centro, acepto Infonavit' }), 'venta')
  assert.equal(decide({ text: 'Apartamento de tres habitaciones', title: 'Apartamento', price: 'DOP25,000' }), 'otra_ciudad')
  assert.equal(decide({ text: 'Buenas noches a todos' }), 'sin_relacion')
  assert.equal(decide({ text: 'Busco casa de 2 recámaras por el Centro' }), null)
})

test('"ventanas" no es venta, "comprobante" no es compra y se leen letras decorativas', () => {
  assert.equal(decide({ text: 'Casa con ventanas nuevas, $8,000 mensuales, comprobante de ingresos' }), null)
  assert.equal(decide({ text: 'Casa en venta o en 𝐑𝐄𝐍𝐓𝐀' }), null)
  assert.equal(decide({ text: 'Casa con terreno amplio, $9,000 al mes' }), null)
})

test('un "no" de la IA solo se pone en duda si los datos lo contradicen', () => {
  const likely = (p: ApifyPost) => looksLikeRental(readPost(p))
  assert.equal(likely({ text: 'Se renta departamento amueblado, depósito y mes', attachments: [photo(1)] }), true)
  assert.equal(likely({ text: 'Se renta local comercial con baño', title: '1 bed · 1 bath · House', price: 'MX$12,000' }), false)
  assert.equal(likely({ text: 'Casa en venta', title: '3 beds · 1 bath · House', price: 'MX$1' }), false)
  assert.equal(likely({ text: 'Departamento en renta en zona centro', location: 'Tijuana, BC', attachments: [photo(1)] }), false)
  assert.equal(likely({ text: '', title: 'Refrigerador', price: 'MX$7,500', attachments: [photo(1)] }), false)
})

test('teléfonos escritos de varias formas; un precio no es un teléfono', () => {
  assert.deepEqual(extractPhones('WhatsApp (686) 555-0101 o +52 1 686 555 0102, renta $12,500'), ['6865550101', '6865550102'])
  assert.deepEqual(readPost({ text: 'Informes', actionLink: { url: 'https://api.whatsapp.com/send?phone=5216865550103&x=1' } }).phones, ['6865550103'])
  assert.deepEqual(extractPhones('Folio 12345678901234'), [])
})

test('antigüedad: una compartida cuenta desde el original', () => {
  const now = Date.parse('2026-12-29T00:00:00Z')
  assert.deepEqual(ageFlags('2026-12-28T00:00:00Z', null, now), [])
  assert.deepEqual(ageFlags('2026-12-10T00:00:00Z', null, now), ['confirmar_vigencia'])
  assert.deepEqual(ageFlags('2026-12-28T00:00:00Z', '2026-08-01T00:00:00Z', now), ['posible_vencida'])
  assert.deepEqual(ageFlags(null, null, now), ['confirmar_vigencia'])
})

test('recuperar el historial elige lo que no se leyó y respeta al operador', () => {
  const post = (id: string, raw: ApifyPost, extra: Partial<StoredPost> = {}): StoredPost => ({ id, status: 'ignored', group_key: 'g:a', posted_at: '2026-12-20T00:00:00Z', raw, decision: null, ...extra })
  const newer = post('nueva', listing, { posted_at: '2026-12-28T00:00:00Z' })
  assert.deepEqual(planRecovery([post('ficha', listing), newer, post('compartida', shared), post('auto', { title: '2016 Honda Civic', price: 'MX$9,000' })]).map((c) => c.id), ['nueva', 'ficha', 'compartida'])
  assert.equal(recoverable(post('x', { text: 'Curso de repostería', attachments: [photo(1)] })), null, 'la IA ya leyó este texto')
  assert.equal(recoverable(post('x', listing, { decision: { by: 'ia', version: 2 } })), null, 'ya se evaluó con estas reglas')
  assert.equal(recoverable(post('x', listing, { decision: { by: 'operador' } })), null)
  assert.equal(recoverable(post('x', listing, { status: 'saved' })), null)
  assert.equal(recoverable(post('x', {})), null, 'contenido ya purgado')
})
