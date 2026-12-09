// La aprobación no puede dar "éxito" cuando la base no actualizó ninguna fila (RLS).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ensureUpdated } from '../lib/approval.ts'

test('REGRESIÓN: 0 filas actualizadas (RLS) lanza error en vez de reportar "publicada"', () => {
  assert.throws(() => ensureUpdated([], 'la propiedad'), /No se pudo publicar la propiedad/)
  assert.throws(() => ensureUpdated(null, 'la solicitud'), /No se pudo publicar la solicitud/)
  assert.throws(() => ensureUpdated(undefined, 'la solicitud'), /operador/)
})

test('1 o más filas actualizadas → sin error', () => {
  assert.doesNotThrow(() => ensureUpdated([{ id: 'x' }], 'la propiedad'))
  assert.doesNotThrow(() => ensureUpdated([{ id: 'x' }, { id: 'y' }], 'la solicitud'))
})
