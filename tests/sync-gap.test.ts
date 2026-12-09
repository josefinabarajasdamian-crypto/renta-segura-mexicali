// RS-007: el aviso de "hueco" no debe saltar entre corridas normales del Schedule.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_GAP_WARNING_MS, gapWarningMs, isGapGroup } from '../lib/sync-gap.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T00:00:00Z')
const runs = (everyMin: number, n: number, kind = 'scheduled') =>
  Array.from({ length: n }, (_, i) => ({ run_kind: kind, started_at: new Date(T0 + i * everyMin * MIN).toISOString() }))

test('REGRESIÓN: con corridas cada 60 min, 50 min sin éxito NO es alarma (antes lo era a los 45)', () => {
  const threshold = gapWarningMs(runs(60, 6))
  assert.equal(threshold, 100 * MIN)
  const group = { needs_recovery: false, last_success_at: new Date(T0 - 50 * MIN).toISOString() }
  assert.equal(isGapGroup(group, threshold, T0), false)
})

test('con corridas cada 60 min, 2 horas sin éxito SÍ es alarma (el Schedule dejó de correr)', () => {
  const threshold = gapWarningMs(runs(60, 6))
  assert.equal(isGapGroup({ needs_recovery: false, last_success_at: new Date(T0 - 120 * MIN).toISOString() }, threshold, T0), true)
})

test('con corridas cada 15 min el umbral sigue siendo 45 min', () => {
  assert.equal(gapWarningMs(runs(15, 8)), 45 * MIN)
})

test('las corridas manuales no distorsionan el intervalo del Schedule', () => {
  const mixed = [...runs(60, 6), ...runs(7, 5, 'manual')]
  assert.equal(gapWarningMs(mixed), 100 * MIN)
})

test('sin corridas programadas suficientes → umbral por defecto', () => {
  assert.equal(gapWarningMs([]), DEFAULT_GAP_WARNING_MS)
  assert.equal(gapWarningMs(runs(60, 2)), DEFAULT_GAP_WARNING_MS)
  assert.equal(gapWarningMs(runs(60, 6, 'manual')), DEFAULT_GAP_WARNING_MS)
})

test('el umbral tiene tope de 6 horas', () => {
  assert.equal(gapWarningMs(runs(24 * 60, 5)), 6 * 60 * MIN)
})

test('un hueco real (needs_recovery) o un grupo sin éxito SIEMPRE avisa, sin importar el umbral', () => {
  assert.equal(isGapGroup({ needs_recovery: true, last_success_at: new Date(T0).toISOString() }, 6 * 60 * MIN, T0), true)
  assert.equal(isGapGroup({ needs_recovery: false, last_success_at: null }, 6 * 60 * MIN, T0), true)
  assert.equal(isGapGroup({ needs_recovery: false, last_success_at: 'basura' }, 6 * 60 * MIN, T0), true)
})
