// Medición del piloto: proyección conjunta, resultados por día y repaso de borradores.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import { reviewOldDrafts } from '../lib/apify-processing.ts'
import type { GroupState, PlanInput } from '../lib/apify-sync/planner.ts'
import { projectCycle } from '../lib/apify-sync/projection.ts'
import { dailyResults, type RunResult } from '../lib/apify-sync/results.ts'
import { memoryAdmin } from './helpers/memory-admin.ts'

const NOW = Date.parse('2026-12-29T15:00:00Z')
const DAY = 86_400_000
const group = (key: string, over: Partial<GroupState> = {}): GroupState => ({
  group_key: key, extracted: 0, unique_posts: 0, repeated: 0, duplicates: 0, cross_duplicates: 0, useful: 0, demands: 0, zones: 0, freshness_hours: null,
  posts_per_day: null, last_run_at: null, cost_usd: null, recovery_from: null, ...over, group: { group_key: key, url: key, name: null, status: 'active', results_limit: null, priority: 2 },
})
const CASAS = group('casas', { extracted: 107, unique_posts: 107, useful: 49, posts_per_day: 127, last_run_at: new Date(NOW - DAY / 2).toISOString() })
const SOLO = group('solo', { extracted: 566, unique_posts: 566, useful: 92, cross_duplicates: 7, posts_per_day: 785, last_run_at: new Date(NOW - DAY / 2).toISOString() })

test('la proyección conjunta siempre cabe en lo que queda, con cualquier número de grupos', () => {
  for (const leftUsd of [0, 0.05, 1, 3.87, 4]) for (const days of [1, 7, 31]) for (const extra of [0, 1, 6]) for (const y of [0.05, 0.6]) {
    const input: PlanInput = { now: NOW, leftUsd, cycleEnd: new Date(NOW + days * DAY).toISOString(), usdPerPost: 0.007026, explorationShare: 0.15, recoveryShare: 0.1, groups: [CASAS, SOLO, ...Array.from({ length: extra }, (_, i) => group(`n${i}`))] }
    const before = JSON.stringify(input)
    const p = projectCycle(input, { n0: y })
    assert.ok(p.usd <= leftUsd + 1e-9 && p.leftUsd >= -1e-9, JSON.stringify([leftUsd, days, extra, p.usd]))
    assert.equal(p.groups.reduce((n, x) => n + x.posts, 0), p.posts)
    assert.ok(Math.abs(p.usd + p.leftUsd - leftUsd) < 1e-9)
    assert.equal(JSON.stringify(input), before, 'no altera las estadísticas')
    if (leftUsd > 3 && days === 31) assert.ok(p.usd > leftUsd * 0.9 && p.groups.every((x) => x.posts >= 3), 'usa el crédito y no abandona a nadie')
  }
})

const run = (over: Partial<RunResult>): RunResult => ({ day: '2026-12-29', run_id: 'r1', started_at: '2026-12-29T15:07:00Z', kind: 'scheduled', status: 'succeeded', plan_date: '2026-12-29', group_key: 'a', extracted: 10, new_posts: 10, repeated: 0, duplicates: 0, cross_duplicates: 0, approved: 0, potential: 0, doubtful: 0, discarded: 0, brand_new: 0, demands: 0, undecided: 0, freshness_hours: null, cost_usd: 0.07, ...over })
test('resultados por día: costo por útil, frescura ponderada, repetidas entre grupos y motivo si no se extrajo', () => {
  const r = dailyResults(
    [run({ approved: 2, potential: 2, freshness_hours: 1, cross_duplicates: 1, duplicates: 2, repeated: 1 }), run({ run_id: 'r2', group_key: 'b', day: '2026-12-30', approved: 1, freshness_hours: 6, doubtful: 3 }), run({ run_id: 'r3', day: '2026-12-31', plan_date: '2026-12-31', cost_usd: null })],
    [{ plan_date: '2026-12-29', status: 'done', reason: null, decisions: [] }],
    [{ day: '2027-01-01', state: 'sin_verificar', detail: 'Apify no responde' }],
  )
  assert.deepEqual(r.days.map((d) => d.day), ['2027-01-01', '2026-12-31', '2026-12-29'], 'la corrida que cruza la medianoche se queda en su plan')
  const [none, open, first] = r.days
  assert.deepEqual([none.note, none.totals.usdPerUseful], ['Apify no responde', null])
  assert.equal(open.totals.usd, null, 'sin costo confirmado no se inventa')
  assert.deepEqual([first.totals.useful, first.totals.approved, first.totals.doubtful, first.totals.freshnessHours, first.totals.repeated, first.totals.crossDuplicates], [5, 3, 3, 2, 3, 1])
  assert.ok(Math.abs((first.totals.usdPerUseful as number) - 0.028) < 1e-9)
})

test('borradores anteriores: se señalan las repetidas sin borrar nada ni tocar lo publicado', async () => {
  const noise = (seed: number) => sharp(Buffer.from(Array.from({ length: 32 * 32 * 3 }, (_, i) => (i * i * seed + i * 31) % 256)), { raw: { width: 32, height: 32, channels: 3 } }).resize(200, 200).jpeg().toBuffer()
  const files: Record<string, Buffer> = { 'https://s/a': await noise(3), 'https://s/b': await noise(7) }
  const fetchImage = async (u: string) => (files[u] ? { buffer: files[u], mimeType: 'image/jpeg' } : null)
  const base = { source: 'apify_facebook', status: 'Disponible', image_phashes: null, import_flags: [], possible_duplicate_of: null, bedrooms: 2, description: null, images: [], whatsapp: '', posted_at: null, renewed_at: null }
  const old = { ...base, id: 'publicada', needs_review: false, price: 12500, zone: 'Nueva Esperanza', whatsapp: '6861940902', images: ['https://s/a', 'https://s/b'], created_at: '2026-08-01T00:00:00Z' }
  const { admin, tables } = memoryAdmin({ properties: [
    old,
    { ...base, id: 'repetida', needs_review: true, price: 12500, zone: 'Nueva Esperanza', whatsapp: '6861940902', images: ['https://s/a', 'https://s/b'], created_at: '2026-12-28T00:00:00Z' },
    { ...base, id: 'otra', needs_review: true, price: 9000, zone: 'Centro', whatsapp: '6861940902', created_at: '2026-12-28T00:00:01Z', import_flags: ['sin_fotos'] },
    { ...base, id: 'foto_caida', needs_review: true, price: 7000, zone: 'Sur', images: ['https://s/x'], created_at: '2026-12-28T00:00:02Z' },
  ] })
  const before = JSON.stringify(old)
  assert.deepEqual(await reviewOldDrafts(admin, fetchImage), { reviewed: 2, flagged: 1 })
  const find = (id: string) => tables.properties.find((p) => p.id === id) as Record<string, unknown>
  assert.deepEqual([find('repetida').import_flags, find('repetida').possible_duplicate_of, find('repetida').needs_review], [['posible_repetida'], 'publicada', true])
  assert.deepEqual([find('otra').import_flags, find('otra').possible_duplicate_of], [['sin_fotos'], null], 'el teléfono solo no basta')
  assert.equal(find('foto_caida').image_phashes, null, 'sin poder leer sus fotos se reintenta después')
  assert.equal(JSON.stringify(find('publicada')), before, 'lo publicado queda idéntico')
  assert.equal(tables.properties.length, 4)
  assert.deepEqual(await reviewOldDrafts(admin, fetchImage), { reviewed: 0, flagged: 0 }, 'cada borrador se revisa una vez')
})
