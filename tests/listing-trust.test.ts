import assert from 'node:assert/strict'
import { test } from 'node:test'
import { budgetLabel, facebookPostUrl, listingTrust, publicPetsPolicy, realImages, roomsLabel } from '../lib/listing-trust.ts'
import { normalizeWhatsapp, whatsappLink } from '../lib/whatsapp.ts'
import { safeRedirectPath } from '../lib/safe-redirect.ts'
import { petsPolicyFrom } from '../lib/apify-sync/field-sanitizers.ts'
import { demandsNearProperties } from '../lib/search-filters.ts'
import { debounce } from '../lib/debounce.ts'

test('un anuncio importado nunca se muestra como verificado', () => {
  assert.equal(listingTrust({ source: 'apify_facebook' }), 'facebook')
  assert.equal(listingTrust({ source: 'captura_facebook' }, { isVerified: true }), 'facebook')
  assert.equal(listingTrust({}, { isVerified: true }), 'verificado')
  assert.equal(listingTrust({}, { isVerified: false }), 'sin-verificar')
  assert.equal(listingTrust({ source: null }, null), 'sin-verificar')
})

test('teléfonos: agrega el código de país y rechaza lo que no sirve', () => {
  assert.equal(normalizeWhatsapp('686 162 7696'), '526861627696')
  assert.equal(normalizeWhatsapp('+52 686 162 7696'), '526861627696')
  assert.equal(normalizeWhatsapp('5216861627696'), '526861627696')
  assert.equal(normalizeWhatsapp('0446861627696'), '526861627696')
  assert.equal(normalizeWhatsapp('+1 760 555 0100'), '17605550100')
  assert.equal(normalizeWhatsapp('686 162 7696 / 686 555 0101'), '526861627696')
  // 10 dígitos que empiezan con 52 son un número local, no el código de país.
  assert.equal(normalizeWhatsapp('5212345678'), '525212345678')
  for (const bad of [null, undefined, '', '12345', '526861112233', '526860000000', '686 234 5678']) {
    assert.equal(normalizeWhatsapp(bad), null, String(bad))
  }
  assert.equal(whatsappLink('', 'hola'), null)
  assert.equal(whatsappLink('6861627696', '¿Sí?'), 'https://wa.me/526861627696?text=%C2%BFS%C3%AD%3F')
})

test('mascotas: sin mención en el anuncio no se afirma nada', () => {
  assert.equal(petsPolicyFrom(null), null)
  assert.equal(petsPolicyFrom(undefined), null)
  assert.equal(petsPolicyFrom(true), 'Acepta mascotas')
  assert.equal(petsPolicyFrom(false), 'No acepta mascotas')
  assert.equal(publicPetsPolicy({ source: 'apify_facebook', petsPolicy: 'No acepta' }), undefined)
  assert.equal(publicPetsPolicy({ source: 'apify_facebook', petsPolicy: 'No acepta mascotas' }), 'No acepta mascotas')
  assert.equal(publicPetsPolicy({ petsPolicy: 'No acepta' }), 'No acepta')
})

test('recámaras, fotos, presupuesto y enlace: solo datos reales', () => {
  assert.equal(roomsLabel({ bedrooms: 3, bathrooms: 1 }), '3 recámaras, 1 baño')
  assert.equal(roomsLabel({ bathrooms: 2 }), '2 baños')
  assert.equal(roomsLabel({}), undefined)
  assert.deepEqual(realImages(['/images/depto-uabc.png', '', 'https://x/a.jpg']), ['https://x/a.jpg'])
  assert.equal(budgetLabel(null), null)
  assert.equal(budgetLabel('6000'), '$6,000 MXN')
  assert.equal(budgetLabel('$6k max'), '$6k max')
  assert.ok(facebookPostUrl('https://www.facebook.com/groups/1/posts/2'))
  for (const bad of ['javascript:alert(1)', 'https://facebook.com.evil.com/x', 'http://facebook.com/x', 'x', null]) {
    assert.equal(facebookPostUrl(bad), null, String(bad))
  }
})

test('redirección tras iniciar sesión: solo rutas internas', () => {
  assert.equal(safeRedirectPath('/dashboard/revision?a=1#b'), '/dashboard/revision?a=1#b')
  for (const bad of [null, '', '@evil.com', '.evil.com', '//evil.com', '/\\evil.com', '/\t/evil.com', '/x/..//evil.com', 'https://evil.com', 'javascript:alert(1)']) {
    assert.equal(safeRedirectPath(bad), '/dashboard', String(bad))
  }
})

test('prospectos: coinciden por zona e ignoran el relleno "Mexicali"', () => {
  const d = (zone: string) => ({ zone }) as never
  assert.deepEqual(demandsNearProperties([d('Prohogar'), d('Mexicali'), d('Palaco'), d('')], [d('prohogar 2da'), d('Mexicali')]), [d('Prohogar')])
})

test('debounce agrupa ráfagas y se puede cancelar', async () => {
  let calls = 0
  const run = debounce(() => calls++, 10)
  for (let i = 0; i < 50; i++) run.call()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls, 1)
  run.call()
  run.cancel()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(calls, 1)
})
