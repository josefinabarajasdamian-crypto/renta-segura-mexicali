// RS-008: la estimación de costo usa el gasto REAL de Apify, no solo resultados × tarifa.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { summarizeApifyUsage } from '../lib/apify-sync/cost.ts'

const NOW = Date.parse('2026-12-09T05:00:00Z')
const H = 3_600_000
const D = 86_400_000
const run = (hoursAgo: number, usd: number | null | undefined, origin = 'SCHEDULER') => ({
  startedAt: new Date(NOW - hoursAgo * H).toISOString(),
  usageTotalUsd: usd,
  origin,
})

test('REGRESIÓN: con $0.035 por corrida el gasto proyectado es ~$25/mes cada hora y ~$100/mes cada 15 min (no $59)', () => {
  const runs = Array.from({ length: 10 }, (_, i) => run(i + 1, 0.035))
  const s = summarizeApifyUsage(runs, NOW)!
  assert.equal(s.avgPerRunUsd, 0.035)
  assert.equal(s.monthlyUsdAt60min, 25.2)
  assert.equal(s.monthlyUsdAt30min, 50.4)
  assert.equal(s.monthlyUsdAt15min, 100.8)
  assert.equal(s.spent30dUsd, 0.35)
  assert.equal(s.runs, 10)
})

test('el promedio usa solo corridas programadas cuando hay al menos 3 (las manuales no distorsionan)', () => {
  const runs = [run(1, 0.03), run(2, 0.03), run(3, 0.03), run(4, 0.5, 'API'), run(5, 0.5, 'API')]
  const s = summarizeApifyUsage(runs, NOW)!
  assert.equal(s.basis, 'programadas')
  assert.equal(s.avgPerRunUsd, 0.03)
  assert.equal(s.spent30dUsd, 1.09) // el gasto sí incluye todo
})

test('con menos de 3 corridas programadas usa todas', () => {
  const s = summarizeApifyUsage([run(1, 0.02), run(2, 0.04, 'API')], NOW)!
  assert.equal(s.basis, 'todas')
  assert.equal(s.avgPerRunUsd, 0.03)
})

test('ignora corridas de más de 30 días y costos inválidos o ausentes', () => {
  const runs = [run(1, 0.02), run(24 * 31, 9), run(2, null), run(3, undefined), run(4, -1), run(5, NaN)]
  const s = summarizeApifyUsage(runs, NOW)!
  assert.equal(s.runs, 1)
  assert.equal(s.spent30dUsd, 0.02)
})

test('sin datos utilizables → null (el panel cae a la estimación por resultados)', () => {
  assert.equal(summarizeApifyUsage([], NOW), null)
  assert.equal(summarizeApifyUsage([run(1, null)], NOW), null)
  assert.equal(summarizeApifyUsage([{ startedAt: 'basura', usageTotalUsd: 0.1 }], NOW), null)
  assert.equal(summarizeApifyUsage([{ startedAt: new Date(NOW - 40 * D).toISOString(), usageTotalUsd: 0.1 }], NOW), null)
})
