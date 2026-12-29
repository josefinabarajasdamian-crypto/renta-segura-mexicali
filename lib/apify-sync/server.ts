// Une el centro de control con Supabase y las variables del servidor.
import { randomBytes, randomUUID } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { createAccountService, toControlError } from './account-service'
import { createAccountStore, loadAccount, type ApifyAccount } from './accounts'
import { buildSyncConfig } from './config'
import { drainQueue, type RunStats } from './core'
import { createApifySource, createGeminiProcessor, createLaunchRequests, createLedgerStore, createPlanStore, createSupabaseSyncStore, loadUsdPerPost, resolveApifyTaskId } from './adapters'
import { reconcile } from './ledger'
import { plannerStep } from './planner-service'

/** Las vistas previas comparten base de datos y cuentas con producción: solo leen. */
export const isPreview = () => process.env.VERCEL_ENV === 'preview'

export function createControlCenter(admin: SupabaseClient, origin = '') {
  const store = createAccountStore(admin)
  // El webhook debe apuntar al dominio estable, no al de un despliegue.
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL
  const baseUrl = production ? `https://${production}` : origin
  const usdPerPost = () => loadUsdPerPost(admin)
  const requests = createLaunchRequests(admin)
  const ledger = createLedgerStore(admin)
  const accounts = createAccountService({
    store,
    env: process.env,
    baseUrl,
    newSecret: () => randomBytes(32).toString('hex'),
    usdPerPost,
    committedUsd: (id) => requests.committedUsd(id),
    ledger,
  })
  const launch = {
    lock: store,
    activeAccount: () => loadAccount(store, 'active'),
    resolveTaskId: (a: { token: string; taskId: string }) => resolveApifyTaskId(a.token, a.taskId),
    requests,
    ledger,
    usdPerPost,
    project: () => accounts.project(),
    assertDeliverable: accounts.assertDeliverable,
  }
  const plans = createPlanStore(admin)
  const planner = { ...launch, store, plans }
  return {
    store, accounts, launch, plans, planner, baseUrl,
    plannerStep: () => plannerStep(planner),
    reconcile: async (a: ApifyAccount) => reconcile(ledger, a, await resolveApifyTaskId(a.token, a.taskId)),
  }
}

/**
 * Clasifica lo ya extraído y pagado; no gasta en Apify. Con la cuenta activa lista
 * también recupera corridas interrumpidas (relee su dataset).
 */
export async function drainPending(admin: SupabaseClient, geminiKey: string, deadlineMs: number, holder: string): Promise<RunStats> {
  const account = await loadAccount(createAccountStore(admin), 'active').catch(() => null)
  const token = account?.token ?? ''
  const taskId = token && account?.taskId ? await resolveApifyTaskId(token, account.taskId).catch(() => '') : ''
  return drainQueue(
    { store: createSupabaseSyncStore(admin, account?.id), apify: createApifySource(token, taskId), processor: createGeminiProcessor(admin, geminiKey), holder: `${holder}:${randomUUID()}` },
    buildSyncConfig(taskId, deadlineMs),
  )
}

/** Respuesta de error sin detalles internos ni credenciales. */
export function controlFailure(scope: string, err: unknown) {
  const e = toControlError(err)
  if (e !== err) console.error(`[${scope}]`, err instanceof Error ? err.message : err)
  return NextResponse.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status })
}
