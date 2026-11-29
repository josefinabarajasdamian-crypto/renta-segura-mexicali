// RS-004.1: regresión del falso negativo del diagnóstico.
// El panel mostraba "Esquema de extracción: falló / migración pendiente" con
// la migración YA aplicada, porque el verificador sondeaba `select id` en
// tablas sin columna `id` (fb_group_checkpoints.group_key, apify_sync_locks.name):
// Postgres respondía 42703 y se interpretaba como "migración pendiente".
// Aquí el PostgREST simulado valida las columnas pedidas contra el DDL REAL
// de la migración, así que un sondeo a una columna inexistente falla igual
// que en producción.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createClient } from '@supabase/supabase-js'
import { checkSyncSchema, evaluateStatusPayload, REQUIRED_COLUMNS, REQUIRED_TABLES, type SchemaStatusPayload } from '../lib/apify-sync/schema-check.ts'

const MIGRATION = fs.readFileSync(new URL('../supabase/migrations/20261128000000_apify_incremental_sync.sql', import.meta.url), 'utf8')

// Columnas por tabla, leídas del DDL de la migración (no escritas a mano).
function parseSchemaFromMigration(): Record<string, string[]> {
  const schema: Record<string, string[]> = {
    // Tablas que ya existían antes de la migración (schema.sql): solo las columnas mínimas.
    import_requests: ['id', 'from_date', 'to_date', 'created_at'],
    properties: ['id'],
    demands: ['id'],
  }
  const re = /create table if not exists public\.(\w+) \(([\s\S]*?)\n\);/g
  for (const m of MIGRATION.matchAll(re)) {
    const cols: string[] = []
    for (const line of m[2].split('\n')) {
      const c = /^ {2}([a-z_]+) /.exec(line)
      if (c && !['primary', 'unique', 'check', 'foreign', 'constraint'].includes(c[1])) cols.push(c[1])
    }
    schema[m[1]] = cols
  }
  for (const m of MIGRATION.matchAll(/alter table public\.(\w+) add column if not exists (\w+)/g)) schema[m[1]].push(m[2])
  return schema
}

const SCHEMA = parseSchemaFromMigration()

// Respuesta REAL de public.apify_sync_schema_status() en la base de producción
// tras la migración (capturada el 2026-11-29), sin cambios.
const PRODUCTION_STATUS: SchemaStatusPayload = {
  tables: {
    apify_sync_runs: { rls: true, exists: true },
    apify_sync_locks: { rls: true, exists: true },
    fb_scraped_posts: { rls: true, exists: true },
    fb_group_checkpoints: { rls: true, exists: true },
  },
  indexes: {
    fb_scraped_posts_group_idx: true,
    fb_scraped_posts_queue_idx: true,
    import_requests_recovery_idx: true,
    import_requests_launching_idx: true,
    apify_sync_runs_started_at_idx: true,
    demands_source_post_key_unique: true,
    fb_scraped_posts_fingerprint_idx: true,
    properties_source_post_key_unique: true,
    fb_scraped_posts_canonical_url_idx: true,
    fb_scraped_posts_fb_post_id_unique: true,
    import_requests_apify_run_id_unique: true,
  },
  functions: Object.fromEntries(
    [
      'apify_sync_schema_status()', 'block_fb_group_recovery(text)', 'begin_apify_sync_run(text,text)', 'release_apify_sync_lock(text,text)',
      'ingest_fb_scraped_posts(uuid,jsonb)', 'purge_fb_scraped_posts_raw(integer)', 'advance_fb_group_checkpoints(uuid,jsonb)',
      'acquire_apify_sync_lock(text,text,integer)', 'fail_fb_group_checkpoints(uuid,text[],text)', 'claim_fb_scraped_posts(text,integer,integer)',
      'complete_fb_scraped_posts(text,jsonb,integer)', 'resolve_import_request(text,timestamptz,text,text[])',
    ].map((f) => [f, { exists: true, client_roles: false, service_role: true }]),
  ),
  migration: '20261128000000_apify_incremental_sync',
}

function postgrestFromDdl(schema: Record<string, string[]>, rpc: () => [number, unknown]): http.RequestListener {
  return (req, res) => {
    const url = new URL(req.url ?? '', 'http://x')
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'content-range': '*/0' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname.endsWith('/rpc/apify_sync_schema_status')) return send(...rpc())
    const table = url.pathname.split('/').pop() as string
    const cols = schema[table]
    if (!cols) return send(404, { code: 'PGRST205', message: `Could not find the table 'public.${table}' in the schema cache` })
    const wanted = (url.searchParams.get('select') ?? '*').split(',')
    for (const c of wanted) {
      if (c !== '*' && !cols.includes(c)) return send(400, { code: '42703', message: `column ${table}.${c} does not exist` })
    }
    send(200, [])
  }
}

async function withServer<T>(handler: http.RequestListener, fn: (url: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}
const client = (url: string) => createClient(url, 'test-key', { auth: { persistSession: false, autoRefreshToken: false } })

test('el DDL parseado de la migración contiene las tablas y columnas que el verificador espera', () => {
  for (const t of REQUIRED_TABLES) assert.ok(SCHEMA[t]?.length > 0, `tabla ${t} no encontrada en la migración`)
  for (const { table, columns } of REQUIRED_COLUMNS) for (const c of columns) assert.ok(SCHEMA[table].includes(c), `${table}.${c} no está en la migración`)
  // Las tablas SIN columna id (causa del falso negativo):
  assert.ok(!SCHEMA.fb_group_checkpoints.includes('id') && SCHEMA.fb_group_checkpoints.includes('group_key'))
  assert.ok(!SCHEMA.apify_sync_locks.includes('id') && SCHEMA.apify_sync_locks.includes('name'))
})

test('CONTROL: sondear `id` en tablas sin id falla con 42703 (reproduce el error de producción)', async () => {
  await withServer(postgrestFromDdl(SCHEMA, () => [200, PRODUCTION_STATUS]), async (url) => {
    for (const t of ['apify_sync_locks', 'fb_group_checkpoints']) {
      const { error } = await client(url).from(t).select('id', { count: 'exact' }).limit(0)
      assert.equal(error?.code, '42703', t)
      assert.match(error?.message ?? '', /does not exist/)
    }
  })
})

test('REGRESIÓN RS-004.1: esquema completo y correcto → ok (antes daba schema_incomplete sin detalle)', async () => {
  await withServer(postgrestFromDdl(SCHEMA, () => [200, PRODUCTION_STATUS]), async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.status, 'ok', JSON.stringify(report.problems))
    assert.equal(report.ok, true)
    assert.deepEqual(report.problems, [])
    assert.deepEqual(report.pendingMigrations, [])
    for (const t of REQUIRED_TABLES) assert.equal(report.tables[t].kind, 'ok', t)
  })
})

test('la respuesta real de producción de apify_sync_schema_status() no genera problemas', () => {
  assert.deepEqual(evaluateStatusPayload(PRODUCTION_STATUS), { missing: [], insecure: [] })
})

test('una tabla existente a la que le falta una columna esperada se reporta con detalle (no "falló" a secas)', async () => {
  const broken = { ...SCHEMA, import_requests: SCHEMA.import_requests.filter((c) => c !== 'apify_run_id') }
  await withServer(postgrestFromDdl(broken, () => [200, PRODUCTION_STATUS]), async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.ok, false)
    assert.equal(report.status, 'schema_incomplete')
    assert.ok(report.problems.some((p) => p.includes('import_requests')), JSON.stringify(report.problems))
    assert.deepEqual(report.pendingMigrations, ['20261128000000_apify_incremental_sync'])
  })
})

test('INVARIANTE: cualquier estado distinto de ok trae al menos un problema legible', async () => {
  const cases: Array<[string, http.RequestListener]> = [
    ['error 500 desconocido', (_q, r) => { r.writeHead(500, { 'content-type': 'application/json' }); r.end(JSON.stringify({ code: 'XX000', message: 'boom' })) }],
    ['permiso denegado', (_q, r) => { r.writeHead(403, { 'content-type': 'application/json' }); r.end(JSON.stringify({ code: '42501', message: 'denied' })) }],
    ['JWT inválido', (_q, r) => { r.writeHead(401, { 'content-type': 'application/json' }); r.end(JSON.stringify({ code: 'PGRST301', message: 'JWT expired' })) }],
    ['tablas inexistentes', postgrestFromDdl({}, () => [200, PRODUCTION_STATUS])],
    ['rpc con error 500', postgrestFromDdl(SCHEMA, () => [500, { code: 'XX000', message: 'rpc roto' }])],
    ['rpc ausente', postgrestFromDdl(SCHEMA, () => [404, { code: 'PGRST202', message: 'no function' }])],
  ]
  for (const [name, handler] of cases) {
    await withServer(handler, async (url) => {
      const report = await checkSyncSchema(client(url))
      assert.equal(report.ok, false, name)
      assert.ok(report.problems.length > 0, `${name}: estado ${report.status} sin problemas`)
      assert.ok(report.problems.every((p) => p.trim().length > 0), name)
    })
  }
})
