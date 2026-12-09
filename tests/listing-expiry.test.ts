// Caducidad del directorio público: 30 días, "Rentado" oculto, renovación.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PUBLIC_LISTING_DAYS, daysLeft, hiddenReason, isPubliclyVisible, listingAnchor } from '../lib/listing-expiry.ts'

const NOW = Date.parse('2026-12-09T12:00:00Z')
const D = 86_400_000
const ago = (days: number) => new Date(NOW - days * D).toISOString()
const base = { status: 'Disponible', createdAt: ago(1) }

test('la vigencia pública es de 30 días', () => assert.equal(PUBLIC_LISTING_DAYS, 30))

test('una publicación reciente se muestra; una de más de 30 días (fecha de Facebook) se oculta como vencida', () => {
  assert.equal(hiddenReason({ ...base, postedAt: ago(3) }, NOW), null)
  assert.equal(hiddenReason({ ...base, postedAt: ago(29.5) }, NOW), null)
  assert.equal(hiddenReason({ ...base, postedAt: ago(30.5) }, NOW), 'vencida')
  assert.equal(hiddenReason({ ...base, postedAt: ago(130) }, NOW), 'vencida')
})

test('REGRESIÓN: se cuenta desde la fecha de Facebook, no desde la importación (anuncio viejo importado hoy)', () => {
  assert.equal(isPubliclyVisible({ status: 'Disponible', createdAt: ago(0.01), postedAt: ago(60) }, NOW), false)
})

test('sin fecha de Facebook se cuenta desde la creación', () => {
  assert.equal(hiddenReason({ status: 'Disponible', createdAt: ago(10) }, NOW), null)
  assert.equal(hiddenReason({ status: 'Disponible', createdAt: ago(45) }, NOW), 'vencida')
})

test('"Rentado" se oculta siempre, aunque sea reciente', () => {
  assert.equal(hiddenReason({ status: 'Rentado', createdAt: ago(0.1), postedAt: ago(0.1) }, NOW), 'rentada')
})

test('"En Trato" sigue visible mientras no venza', () => {
  assert.equal(hiddenReason({ status: 'En Trato', createdAt: ago(5) }, NOW), null)
})

test('RENOVAR: una vencida vuelve a mostrarse con renewedAt reciente, sin alterar la fecha original', () => {
  const vieja = { status: 'Disponible', createdAt: ago(100), postedAt: ago(130) }
  assert.equal(hiddenReason(vieja, NOW), 'vencida')
  const renovada = { ...vieja, renewedAt: ago(1) }
  assert.equal(hiddenReason(renovada, NOW), null)
  assert.equal(Math.round(daysLeft(renovada, NOW)), 29)
  assert.equal(renovada.postedAt, ago(130))
})

test('una renovación ANTERIOR a la publicación no acorta la vigencia', () => {
  const p = { status: 'Disponible', createdAt: ago(2), postedAt: ago(2), renewedAt: ago(200) }
  assert.equal(listingAnchor(p), NOW - 2 * D)
})

test('una renovada que vuelve a vencer a los 30 días de la renovación', () => {
  const p = { status: 'Disponible', createdAt: ago(100), postedAt: ago(130), renewedAt: ago(31) }
  assert.equal(hiddenReason(p, NOW), 'vencida')
})

test('fechas inválidas NO ocultan la propiedad (no se pierde por un dato roto)', () => {
  assert.equal(hiddenReason({ status: 'Disponible', createdAt: 'basura', postedAt: 'x' }, NOW), null)
  assert.ok(Number.isNaN(daysLeft({ status: 'Disponible', createdAt: 'basura' }, NOW)))
})

test('daysLeft cuenta hacia atrás', () => {
  assert.equal(Math.round(daysLeft({ ...base, postedAt: ago(10) }, NOW)), 20)
  assert.ok(daysLeft({ ...base, postedAt: ago(40) }, NOW) < 0)
})
