// RS-005: Gemini puede devolver 1.5 baños; la columna es int.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { toRoomCount } from '../lib/apify-sync/field-sanitizers.ts'

test('REGRESIÓN: "baño y medio" (1.5) ya no rompe la inserción: se convierte a entero', () => {
  assert.equal(toRoomCount(1.5), 2)
  assert.ok(Number.isInteger(toRoomCount(1.5)))
})

test('enteros, ceros y null se conservan', () => {
  assert.equal(toRoomCount(3), 3)
  assert.equal(toRoomCount(0), 0)
  assert.equal(toRoomCount(null), null)
  assert.equal(toRoomCount(undefined), null)
})

test('redondea al entero más cercano', () => {
  assert.equal(toRoomCount(2.4), 2)
  assert.equal(toRoomCount(2.6), 3)
})

test('texto numérico (incluida coma decimal) se normaliza; texto no numérico → null', () => {
  assert.equal(toRoomCount('2'), 2)
  assert.equal(toRoomCount('1,5'), 2)
  assert.equal(toRoomCount('dos'), null)
  assert.equal(toRoomCount(''), null)
})

test('valores imposibles o absurdos → null (no se inventan datos)', () => {
  assert.equal(toRoomCount(-1), null)
  assert.equal(toRoomCount(NaN), null)
  assert.equal(toRoomCount(Infinity), null)
  assert.equal(toRoomCount(500), null)
  assert.equal(toRoomCount({}), null)
})
