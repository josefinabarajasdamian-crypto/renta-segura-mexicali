// RS-006: fecha de publicación mostrada al público.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatPublished, formatRelativeTime, publicationDate } from '../lib/dates.ts'

const NOW = Date.parse('2026-12-08T22:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const MIN = 60_000
const H = 3_600_000
const D = 86_400_000

test('REGRESIÓN: un anuncio de hace 3 semanas importado hoy muestra la fecha de Facebook, no "Hace instantes"', () => {
  const item = { postedAt: ago(21 * D), createdAt: ago(1 * MIN) }
  assert.equal(publicationDate(item), item.postedAt)
  assert.equal(formatPublished(item, NOW), 'Hace 21 días')
  assert.notEqual(formatPublished(item, NOW), 'Hace instantes')
})

test('sin fecha de Facebook se usa la de creación (publicaciones hechas en la propia app)', () => {
  assert.equal(formatPublished({ createdAt: ago(5 * MIN) }, NOW), 'Hace 5 min')
  assert.equal(formatPublished({ postedAt: null, createdAt: ago(2 * H) }, NOW), 'Hace 2 horas')
  assert.equal(formatPublished({ postedAt: undefined, createdAt: ago(1 * H) }, NOW), 'Hace 1 hora')
})

test('una fecha de Facebook inválida no rompe: cae a la fecha de creación', () => {
  assert.equal(formatPublished({ postedAt: 'no-es-fecha', createdAt: ago(3 * H) }, NOW), 'Hace 3 horas')
})

test('relativo: instantes, minutos, horas, ayer y días', () => {
  assert.equal(formatRelativeTime(ago(10_000), NOW), 'Hace instantes')
  assert.equal(formatRelativeTime(ago(45 * MIN), NOW), 'Hace 45 min')
  assert.equal(formatRelativeTime(ago(5 * H), NOW), 'Hace 5 horas')
  assert.equal(formatRelativeTime(ago(30 * H), NOW), 'Ayer')
  assert.equal(formatRelativeTime(ago(10 * D), NOW), 'Hace 10 días')
})

test('fecha ligeramente futura (desfase de reloj) → "Hace instantes", no negativo', () => {
  assert.equal(formatRelativeTime(new Date(NOW + 2 * MIN).toISOString(), NOW), 'Hace instantes')
})

test('desde 30 días se muestra fecha absoluta en español, no "Hace 130 días"', () => {
  const out = formatPublished({ postedAt: '2026-07-29T12:00:00Z', createdAt: ago(1 * MIN) }, NOW)
  assert.match(out, /2026/)
  assert.match(out, /jul/i)
  assert.doesNotMatch(out, /Hace/)
})

test('fecha inválida en ambos campos → cadena vacía (nunca "Hace NaN días")', () => {
  assert.equal(formatPublished({ postedAt: 'x', createdAt: 'y' }, NOW), '')
  assert.equal(formatRelativeTime('basura', NOW), '')
})

import { sortByPublicationDesc } from '../lib/dates.ts'

test('ORDEN: primero la publicación más reciente según la fecha de Facebook, no la de importación', () => {
  const items = [
    { id: 'vieja-importada-hoy', postedAt: ago(20 * D), createdAt: ago(1 * MIN) },
    { id: 'reciente', postedAt: ago(2 * H), createdAt: ago(3 * H) },
    { id: 'sin-fecha-facebook', createdAt: ago(5 * H) },
    { id: 'media', postedAt: ago(3 * D), createdAt: ago(2 * MIN) },
  ]
  assert.deepEqual(sortByPublicationDesc(items).map((i) => i.id), ['reciente', 'sin-fecha-facebook', 'media', 'vieja-importada-hoy'])
})

test('ORDEN: no modifica el arreglo original y desempata por fecha de creación', () => {
  const items = [
    { id: 'a', postedAt: ago(1 * H), createdAt: ago(10 * MIN) },
    { id: 'b', postedAt: ago(1 * H), createdAt: ago(5 * MIN) },
  ]
  const copy = [...items]
  assert.deepEqual(sortByPublicationDesc(items).map((i) => i.id), ['b', 'a'])
  assert.deepEqual(items, copy)
})

test('ORDEN: fechas inválidas no rompen el ordenamiento (quedan al final)', () => {
  const items = [
    { id: 'rota', postedAt: 'x', createdAt: 'y' },
    { id: 'ok', createdAt: ago(1 * H) },
  ]
  assert.deepEqual(sortByPublicationDesc(items).map((i) => i.id), ['ok', 'rota'])
})
