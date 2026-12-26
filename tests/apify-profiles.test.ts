// Perfiles de cuenta de Apify: uno activo, sin conmutación automática.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolveApifyProfile } from '../lib/apify-sync/profiles.ts'

const MAIN = { APIFY_TOKEN: 'tok-a', APIFY_TASK_ID: 'task-a', APIFY_WEBHOOK_SECRET: 'sec-a' }
const ALT = { APIFY_ALT_TOKEN: 'tok-b', APIFY_ALT_TASK_ID: 'task-b', APIFY_ALT_WEBHOOK_SECRET: 'sec-b' }
const AUTH = { APIFY_ALT_AUTHORIZATION_REF: 'ticket-123' }

test('sin APIFY_ACTIVE_PROFILE se usan las variables de siempre', () => {
  const p = resolveApifyProfile({ ...MAIN, ...ALT, ...AUTH })
  assert.deepEqual([p.id, p.token, p.taskId, p.webhookSecret, p.ready], ['principal', 'tok-a', 'task-a', 'sec-a', true])
})

test('la alterna sin autorización se rechaza y no expone sus credenciales', () => {
  const p = resolveApifyProfile({ ...MAIN, ...ALT, APIFY_ACTIVE_PROFILE: 'alterna', APIFY_ALT_AUTHORIZATION_REF: '  ' })
  assert.equal(p.ready, false)
  assert.deepEqual([p.token, p.taskId, p.webhookSecret], ['', '', ''])
  assert.match(p.problems[0], /AUTHORIZATION_REF/)
})

test('la alterna autorizada usa solo sus credenciales y volver a principal restaura todo', () => {
  const env = { ...MAIN, ...ALT, ...AUTH, APIFY_ACTIVE_PROFILE: 'alterna' }
  const p = resolveApifyProfile(env)
  assert.deepEqual([p.id, p.token, p.taskId, p.webhookSecret, p.ready], ['alterna', 'tok-b', 'task-b', 'sec-b', true])
  assert.equal(resolveApifyProfile({ ...env, APIFY_ACTIVE_PROFILE: 'principal' }).token, 'tok-a')
})

test('un perfil incompleto o desconocido NO cae al otro', () => {
  const partial = resolveApifyProfile({ ...MAIN, ...ALT, ...AUTH, APIFY_ALT_TOKEN: '', APIFY_ACTIVE_PROFILE: 'alterna' })
  assert.deepEqual([partial.ready, partial.token, partial.problems], [false, '', ['APIFY_ALT_TOKEN']])
  const unknown = resolveApifyProfile({ ...MAIN, APIFY_ACTIVE_PROFILE: 'otra' })
  assert.deepEqual([unknown.ready, unknown.id, unknown.token], [false, null, ''])
})

test('credenciales copiadas de la principal se detectan sin mostrar valores', () => {
  const p = resolveApifyProfile({
    ...MAIN, ...ALT, ...AUTH,
    APIFY_ALT_TOKEN: 'tok-a', APIFY_ALT_WEBHOOK_SECRET: 'sec-a', APIFY_ACTIVE_PROFILE: 'alterna',
  })
  assert.equal(p.ready, false)
  assert.equal(p.problems.length, 2)
  assert.equal(p.token, '')
  assert.doesNotMatch(p.problems.join(), /tok-a|sec-a/)
})
