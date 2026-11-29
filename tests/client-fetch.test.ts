// RS-003.2: clasificación de fallos de red del navegador ("Failed to fetch").
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ApiError, apiFetchJson, classifyResponse, classifyThrown } from '../lib/client-fetch.ts'

const realFetch = globalThis.fetch
const silence = () => {
  const orig = console.error
  console.error = () => {}
  return () => {
    console.error = orig
  }
}

test('classifyThrown distingue offline, timeout, cancelación y red', () => {
  assert.equal(classifyThrown(new TypeError('Failed to fetch'), { online: false }), 'offline')
  assert.equal(classifyThrown(new Error('x'), { timedOut: true }), 'timeout')
  assert.equal(classifyThrown(new DOMException('abort', 'AbortError'), { callerAborted: true }), 'aborted')
  assert.equal(classifyThrown(new TypeError('Failed to fetch'), { online: true }), 'network')
})

test('classifyResponse distingue redirección, Vercel, sesión, permisos y esquema', () => {
  const base = { status: 200, ok: true, contentType: 'application/json', body: null }
  assert.equal(classifyResponse({ ...base, type: 'opaqueredirect', status: 0, ok: false }), 'redirect')
  assert.equal(classifyResponse({ ...base, status: 401, ok: false, contentType: 'text/html' }), 'vercel_protection')
  assert.equal(classifyResponse({ ...base, status: 401, ok: false, body: { code: 'no_session' } }), 'no_session')
  assert.equal(classifyResponse({ ...base, status: 403, ok: false, body: { code: 'not_admin' } }), 'forbidden')
  assert.equal(classifyResponse({ ...base, status: 503, ok: false, body: { code: 'schema_incomplete' } }), 'schema_incomplete')
  assert.equal(classifyResponse({ ...base, status: 500, ok: false, body: { error: 'x' } }), 'server')
  assert.equal(classifyResponse({ ...base, status: 502, ok: false, contentType: 'text/html' }), 'server')
  assert.equal(classifyResponse(base), null)
})

test('apiFetchJson: una redirección (opaqueredirect) no se confunde con "Failed to fetch"', async () => {
  const restore = silence()
  globalThis.fetch = (async () => ({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() })) as unknown as typeof fetch
  try {
    await assert.rejects(apiFetchJson('/api/x'), (e: unknown) => e instanceof ApiError && e.kind === 'redirect')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('apiFetchJson: TypeError de red → network; 401 JSON → no_session; ok → datos', async () => {
  const restore = silence()
  try {
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch')
    }) as unknown as typeof fetch
    await assert.rejects(apiFetchJson('/api/x'), (e: unknown) => e instanceof ApiError && e.kind === 'network')

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Sesión expirada', code: 'no_session' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch
    await assert.rejects(apiFetchJson('/api/x'), (e: unknown) => e instanceof ApiError && e.kind === 'no_session' && e.status === 401)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ hola: 1 }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    assert.deepEqual(await apiFetchJson('/api/x'), { hola: 1 })
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('apiFetchJson: timeout propio → timeout; no registra la query string', async () => {
  const logged: unknown[] = []
  const orig = console.error
  console.error = (...a: unknown[]) => void logged.push(a)
  globalThis.fetch = ((_u: string, init: RequestInit) =>
    new Promise((_r, rej) => {
      init.signal?.addEventListener('abort', () => rej(new DOMException('abort', 'AbortError')))
    })) as unknown as typeof fetch
  try {
    await assert.rejects(apiFetchJson('/api/x?token=SECRETO', { timeoutMs: 20 }), (e: unknown) => e instanceof ApiError && e.kind === 'timeout')
    assert.ok(!JSON.stringify(logged).includes('SECRETO'), 'el log no incluye la query string')
  } finally {
    globalThis.fetch = realFetch
    console.error = orig
  }
})
