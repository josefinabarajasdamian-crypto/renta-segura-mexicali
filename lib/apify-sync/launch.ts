// Único punto que lanza corridas de pago: extracción manual y recuperación de
// huecos. Con el bloqueo de operaciones, sobre la cuenta activa, con el
// presupuesto revisado y con un tope de costo que aplica la propia Apify.
import type { ApifyAccount } from './accounts.ts'
import { assertBudget, ControlError, createApifyCall, createApifyControl, NO_RESPONSE, type FetchLike } from './control.ts'
import { withOpsLock, type LockStore } from './ops-lock.ts'
import { runCapUsd, runInputs, type Project, type RunInput } from './project.ts'

export interface LaunchRequests {
  create(r: { kind: 'manual' | 'recovery'; input: RunInput; accountId: string | null; from?: string; to?: string }): Promise<string>
  link(id: string, apifyRunId: string): Promise<void>
  fail(id: string): Promise<void>
  /** Una extracción manual de los últimos minutos que aún no termina. */
  manualInProgress(): Promise<boolean>
}

export interface LaunchDeps {
  lock: LockStore
  activeAccount: () => Promise<ApifyAccount | null>
  resolveTaskId: (account: ApifyAccount) => Promise<string>
  requests: LaunchRequests
  usdPerPost: () => Promise<number>
  fetchImpl?: FetchLike
}

/**
 * Pide la corrida una sola vez. Si Apify no contesta no se repite (podría pagarse
 * dos veces): se busca entre las recientes. Null = no se sabe si arrancó.
 */
async function startRun(token: string, taskId: string, input: RunInput, capUsd: number, fetchImpl?: FetchLike): Promise<string | null> {
  const call = createApifyCall(token, { fetchImpl, timeoutMs: 20_000 })
  const path = `/actor-tasks/${encodeURIComponent(taskId)}/runs`
  type Runs = { data?: { items?: Array<{ id: string; meta?: { origin?: string } }> } }
  const recent = () => createApifyCall(token, { fetchImpl })<Runs>(`${path}?limit=10&desc=true`)
  // Las que ya existían: así no se confunde una corrida anterior con esta.
  const before = new Set((await recent()).data?.items?.map((r) => r.id))
  try {
    const run = await call<{ data?: { id?: string } }>(`${path}?maxTotalChargeUsd=${capUsd}`, 'POST', input)
    if (run.data?.id) return run.data.id
  } catch (err) {
    const status = err instanceof ControlError ? err.apifyStatus : NO_RESPONSE
    if (status !== undefined && status >= 400 && status < 500) throw err
  }
  const after = await recent().catch(() => null)
  return after?.data?.items?.find((r) => r.meta?.origin === 'API' && !before.has(r.id))?.id ?? null
}

async function readyAccount(deps: Pick<LaunchDeps, 'activeAccount'>): Promise<ApifyAccount> {
  const account = await deps.activeAccount()
  if (!account?.ready) throw new ControlError(`La cuenta activa de Apify no está lista: ${account?.problems.join(', ') ?? 'no hay ninguna activa'}.`)
  return account
}

/** Extracción manual de todos los grupos activos. */
export async function launchManual(
  deps: LaunchDeps & { project: () => Promise<Project>; assertDeliverable: (a: ApifyAccount) => Promise<void> },
  o: { from?: string; to?: string; confirm: boolean },
): Promise<{ started: number; unknown: number; maxPosts: number }> {
  return withOpsLock(deps.lock, async () => {
    const account = await readyAccount(deps)
    const inputs = runInputs(await deps.project(), o.from ? { onlyPostsNewerThan: o.from, viewOption: 'CHRONOLOGICAL' } : {})
    if (inputs.length === 0) throw new ControlError('No hay grupos de Facebook activos. Agrega o reactiva uno.')
    if (await deps.requests.manualInProgress()) throw new ControlError('Ya hay una extracción manual en curso. Espera a que termine.', 409, undefined, 'busy')
    const taskId = await deps.resolveTaskId(account)
    const price = await deps.usdPerPost()
    const maxPosts = inputs.reduce((n, i) => n + i.startUrls.length * i.resultsLimit, 0)
    await assertBudget({
      mode: 'run',
      limits: account.limits,
      control: createApifyControl(account.token, taskId, { fetchImpl: deps.fetchImpl }),
      volume: { groups: inputs.reduce((n, i) => n + i.startUrls.length, 0), runs: inputs.length, maxPosts },
      usdPerPost: price,
      confirmed: o.confirm,
    })
    await deps.assertDeliverable(account)

    let started = 0
    let unknown = 0
    for (const input of inputs) {
      // Se registra ANTES de lanzar: si el webhook llega primero, la reclama por su input.
      const id = await deps.requests.create({ kind: 'manual', input, accountId: account.id, from: o.from, to: o.to })
      try {
        const runId = await startRun(account.token, taskId, input, runCapUsd(input, price), deps.fetchImpl)
        if (runId) {
          await deps.requests.link(id, runId)
          started++
        } else unknown++ // Queda 'launching': el webhook la vinculará si arrancó.
      } catch (err) {
        await deps.requests.fail(id)
        if (started + unknown === 0) throw err
      }
    }
    return { started, unknown, maxPosts }
  })
}

/**
 * Corrida de recuperación de un grupo. Sin nadie que confirme: si no cabe entera
 * en el presupuesto, no se lanza. Solo si la cuenta que la pide sigue activa.
 */
export async function launchRecovery(deps: Omit<LaunchDeps, 'requests'>, accountId: string | null, input: RunInput): Promise<{ id: string } | { unknown: true }> {
  return withOpsLock(deps.lock, async () => {
    const account = await readyAccount(deps)
    if (account.id !== accountId) throw new ControlError('la cuenta ya no es la activa')
    const taskId = await deps.resolveTaskId(account)
    const price = await deps.usdPerPost()
    await assertBudget({
      mode: 'run',
      strict: true,
      limits: account.limits,
      control: createApifyControl(account.token, taskId, { fetchImpl: deps.fetchImpl }),
      volume: { groups: 1, runs: 1, maxPosts: input.resultsLimit * input.startUrls.length },
      usdPerPost: price,
    })
    const id = await startRun(account.token, taskId, input, runCapUsd(input, price), deps.fetchImpl)
    return id ? { id } : { unknown: true }
  })
}
