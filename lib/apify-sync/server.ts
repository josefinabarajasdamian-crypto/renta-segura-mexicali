// Une el centro de control con Supabase y las variables del servidor.
import { randomBytes } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { createAccountService, toControlError } from './account-service'
import { createAccountStore, loadAccount } from './accounts'
import { createLaunchRequests, loadUsdPerPost, resolveApifyTaskId } from './adapters'

/** Las vistas previas comparten base de datos y cuentas con producción: solo leen. */
export const isPreview = () => process.env.VERCEL_ENV === 'preview'

export function createControlCenter(admin: SupabaseClient, origin = '') {
  const store = createAccountStore(admin)
  // El webhook debe apuntar al dominio estable, no al de un despliegue.
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL
  const usdPerPost = () => loadUsdPerPost(admin)
  const requests = createLaunchRequests(admin)
  const accounts = createAccountService({
    store,
    env: process.env,
    baseUrl: production ? `https://${production}` : origin,
    newSecret: () => randomBytes(32).toString('hex'),
    usdPerPost,
    committedUsd: (id) => requests.committedUsd(id),
  })
  const launch = {
    lock: store,
    activeAccount: () => loadAccount(store, 'active'),
    resolveTaskId: (a: { token: string; taskId: string }) => resolveApifyTaskId(a.token, a.taskId),
    requests,
    usdPerPost,
    project: () => accounts.project(),
    assertDeliverable: accounts.assertDeliverable,
  }
  return { store, accounts, launch }
}

/** Respuesta de error sin detalles internos ni credenciales. */
export function controlFailure(scope: string, err: unknown) {
  const e = toControlError(err)
  if (e !== err) console.error(`[${scope}]`, err instanceof Error ? err.message : err)
  return NextResponse.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status })
}
