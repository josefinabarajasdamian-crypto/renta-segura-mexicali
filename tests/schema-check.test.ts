// RS-003.2: el diagnóstico NO puede dar positivo cuando faltan tablas o
// funciones. Se levanta un PostgREST simulado (HTTP real) y se usa el cliente
// real de supabase-js, para reproducir el falso positivo original.
// Ejecutar: pnpm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createClient } from '@supabase/supabase-js'
import {
  checkSyncSchema,
  classifyPostgrestError,
  evaluateStatusPayload,
  REQUIRED_TABLES,
  type SchemaStatusPayload,
} from '../lib/apify-sync/schema-check.ts'

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void

async function withServer<T>(handler: Handler, fn: (url: string) => Promise<T>): Promise<T> {
  const server = http.createServer(handler)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    return await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

const client = (url: string) =>
  createClient(url, 'service-role-test-key', { auth: { persistSession: false, autoRefreshToken: false } })

const json = (res: http.ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'content-range': '*/0', ...extra })
  res.end(JSON.stringify(body))
}

// Comportamiento real de PostgREST para una tabla que no está en el esquema.
const postgrestMissingTable: Handler = (req, res) => {
  const table = new URL(req.url ?? '', 'http://x').pathname.split('/').pop()
  if (req.method === 'HEAD') {
    res.writeHead(404) // HEAD: 404 SIN cuerpo
    return res.end()
  }
  json(res, 404, {
    code: 'PGRST205',
    details: null,
    hint: null,
    message: `Could not find the table 'public.${table}' in the schema cache`,
  })
}

const allOkPayload = (): SchemaStatusPayload => ({
  migration: '20261128000000_apify_incremental_sync',
  tables: Object.fromEntries(REQUIRED_TABLES.map((t) => [t, { exists: true, rls: true }])),
  functions: { 'begin_apify_sync_run(text,text)': { exists: true, service_role: true, client_roles: false } },
  indexes: { fb_scraped_posts_queue_idx: true },
})

function postgrestHealthy(rpc: (res: http.ServerResponse) => void): Handler {
  return (req, res) => {
    const path = new URL(req.url ?? '', 'http://x').pathname
    if (path.includes('/rpc/apify_sync_schema_status')) return rpc(res)
    json(res, 200, [])
  }
}

test('REPRODUCCIÓN: HEAD a una tabla inexistente NO devuelve error en supabase-js (falso positivo original)', async () => {
  await withServer(postgrestMissingTable, async (url) => {
    const { error, status } = await client(url).from('apify_sync_runs').select('id', { head: true }).limit(1)
    assert.equal(error, null, 'postgrest-js trata 404 sin cuerpo como éxito: por eso el diagnóstico marcaba verde')
    assert.equal(status, 204)
    // En cambio, GET sí informa la falta de la tabla:
    const get = await client(url).from('apify_sync_runs').select('id', { count: 'exact' }).limit(0)
    assert.equal(get.error?.code, 'PGRST205')
  })
})

test('tablas inexistentes → schema_incomplete con migración pendiente e instrucciones', async () => {
  await withServer(postgrestMissingTable, async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.ok, false)
    assert.equal(report.status, 'schema_incomplete')
    assert.deepEqual(report.pendingMigrations, ['20261128000000_apify_incremental_sync'])
    for (const t of REQUIRED_TABLES) assert.equal(report.tables[t].kind, 'missing_table', t)
    assert.ok(report.problems.some((p) => p.includes('public.apify_sync_runs')))
    assert.ok(report.instructions.some((i) => i.includes('to_regclass')), 'explica cómo distinguir migración pendiente de caché')
    assert.ok(report.instructions.some((i) => i.includes('notify pgrst')))
    assert.ok(report.instructions.some((i) => i.includes('backup_apify_sync.sql')))
  })
})

test('permiso denegado (42501) → permissions, no schema_incomplete', async () => {
  await withServer((_req, res) => json(res, 403, { code: '42501', message: 'permission denied for table apify_sync_runs' }), async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.status, 'permissions')
    assert.equal(report.ok, false)
    assert.deepEqual(report.pendingMigrations, [])
  })
})

test('JWT expirado/credenciales inválidas → auth', async () => {
  await withServer((_req, res) => json(res, 401, { code: 'PGRST301', message: 'JWT expired' }), async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.status, 'auth')
    assert.ok(report.instructions.some((i) => i.includes('SUPABASE_SERVICE_ROLE_KEY')))
  })
})

test('servidor inalcanzable → connectivity', async () => {
  const server = http.createServer()
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  await new Promise((r) => server.close(r)) // puerto cerrado: conexión rechazada
  const report = await checkSyncSchema(client(`http://127.0.0.1:${port}`))
  assert.equal(report.status, 'connectivity')
  assert.equal(report.ok, false)
})

test('tablas presentes pero falta apify_sync_schema_status() → schema_incomplete (no verde)', async () => {
  await withServer(
    postgrestHealthy((res) => json(res, 404, { code: 'PGRST202', message: 'Could not find the function public.apify_sync_schema_status in the schema cache' })),
    async (url) => {
      const report = await checkSyncSchema(client(url))
      assert.equal(report.ok, false)
      assert.equal(report.status, 'schema_incomplete')
      assert.ok(report.problems.some((p) => p.includes('apify_sync_schema_status')))
    },
  )
})

test('todo presente → ok', async () => {
  await withServer(postgrestHealthy((res) => json(res, 200, allOkPayload())), async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.status, 'ok')
    assert.equal(report.ok, true)
    assert.deepEqual(report.problems, [])
  })
})

test('función ausente, índice ausente o ejecutable por anon → no ok', async () => {
  const bad = allOkPayload()
  bad.functions!['claim_fb_scraped_posts(text,integer,integer)'] = { exists: false, service_role: false, client_roles: false }
  bad.functions!['purge_fb_scraped_posts_raw(integer)'] = { exists: true, service_role: true, client_roles: true }
  bad.indexes!['fb_scraped_posts_group_idx'] = false
  bad.tables!['fb_scraped_posts'] = { exists: true, rls: false }
  const r = evaluateStatusPayload(bad)
  assert.deepEqual(r.missing.sort(), ['función claim_fb_scraped_posts(text,integer,integer)', 'índice fb_scraped_posts_group_idx'].sort())
  assert.equal(r.insecure.length, 2)

  await withServer(postgrestHealthy((res) => json(res, 200, bad)), async (url) => {
    const report = await checkSyncSchema(client(url))
    assert.equal(report.ok, false)
    assert.equal(report.status, 'schema_incomplete')
  })
})

test('classifyPostgrestError', () => {
  assert.equal(classifyPostgrestError(null), 'ok')
  assert.equal(classifyPostgrestError({ code: 'PGRST205' }), 'missing_table')
  assert.equal(classifyPostgrestError({ code: '42P01' }), 'missing_table')
  assert.equal(classifyPostgrestError({ code: '42703' }), 'missing_column')
  assert.equal(classifyPostgrestError({ code: 'PGRST202' }), 'missing_function')
  assert.equal(classifyPostgrestError({ code: '42501' }), 'permission_denied')
  assert.equal(classifyPostgrestError({ code: 'PGRST301' }), 'auth')
  assert.equal(classifyPostgrestError({ message: 'TypeError: fetch failed' }), 'connectivity')
  assert.equal(classifyPostgrestError({ code: '23505', message: 'duplicate' }), 'unknown')
})
