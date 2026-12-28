// Único punto que lanza corridas de pago: plan diario, extracción manual y
// recuperación de huecos. Con el bloqueo de operaciones, sobre la cuenta activa, con el
// presupuesto revisado y con un tope de costo que aplica la propia Apify.
import type { ApifyAccount } from './accounts.ts'
import { assertBudget, ControlError, createApifyCall, createApifyControl, NO_RESPONSE, type FetchLike } from './control.ts'
import { withOpsLock, type LockStore } from './ops-lock.ts'
import { runCapUsd, runInputs, type Project, type RunInput } from './project.ts'

export interface LaunchRequests {
  create(r: { kind: 'manual' | 'recovery' | 'scheduled'; plan?: { id: string; batch: number }; input: RunInput; accountId: string | null; maxCostUsd: number; from?: string; to?: string }): Promise<string>
  link(id: string, apifyRunId: string): Promise<void>
  fail(id: string): Promise<void>
  /** Una extracción manual de los últimos minutos que aún no termina. */
  manualInProgress(): Promise<boolean>
  /** Costo máximo de lo lanzado con esa cuenta que aún no termina. */
  committedUsd(accountId: string | null, exceptId?: string): Promise<number>
  /** Una recuperación sigue haciendo falta: el hueco existe, el grupo está activo y nadie más la pidió. */
  recoveryStillNeeded(requestId: string): Promise<boolean>
  setMaxCost(id: string, usd: number): Promise<void>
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

export async function readyAccount(deps: Pick<LaunchDeps, 'activeAccount'>): Promise<ApifyAccount> {
  const account = await deps.activeAccount()
  if (!account?.ready) throw new ControlError(`La cuenta activa de Apify no está lista: ${account?.problems.join(', ') ?? 'no hay ninguna activa'}.`)
  return account
}

/** El tope que se autoriza a Apify nunca pasa de lo que queda. */
const capWithin = (input: RunInput, price: number, leftUsd: number) => Math.min(runCapUsd(input, price), Math.floor(leftUsd * 1000 + 1e-6) / 1000)

interface Order {
  kind: 'manual' | 'scheduled'
  from?: string
  to?: string
  plan?: { id: string; batch: number }
}

/** Lanza una corrida por input. Quien llama ya tiene el bloqueo de operaciones. */
export async function launchInputs(
  deps: LaunchDeps & { assertDeliverable: (a: ApifyAccount) => Promise<void> },
  account: ApifyAccount,
  inputs: RunInput[],
  order: Order,
  /** Última palabra antes de pagar, con el costo máximo y lo que queda. */
  approve?: (costUsd: number, budget: { leftUsd: number; cycleEnd: string | null }) => void,
): Promise<{ started: number; unknown: number; maxPosts: number }> {
  const taskId = await deps.resolveTaskId(account)
  const price = await deps.usdPerPost()
  const maxPosts = inputs.reduce((n, i) => n + i.startUrls.length * i.resultsLimit, 0)
  const budget = await assertBudget({
    limits: account.limits,
    control: createApifyControl(account.token, taskId, { fetchImpl: deps.fetchImpl }),
    volume: { groups: inputs.reduce((n, i) => n + i.startUrls.length, 0), runs: inputs.length, maxPosts },
    usdPerPost: price,
    committedUsd: await deps.requests.committedUsd(account.id),
  })
  approve?.(maxPosts * price, budget)
  await deps.assertDeliverable(account)
  let { leftUsd } = budget
  let started = 0
  let unknown = 0
  for (const input of inputs) {
    // Se registra ANTES de lanzar: si el webhook llega primero, la reclama por su input.
    const cap = capWithin(input, price, leftUsd)
    leftUsd -= cap
    const id = await deps.requests.create({ ...order, input, accountId: account.id, maxCostUsd: cap })
    try {
      const runId = await startRun(account.token, taskId, input, cap, deps.fetchImpl)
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
}

/** Extracción manual de todos los grupos activos, aparte del plan del día. */
export async function launchManual(
  deps: LaunchDeps & { project: () => Promise<Project>; assertDeliverable: (a: ApifyAccount) => Promise<void> },
  o: { from?: string; to?: string; confirm?: boolean },
): Promise<{ started: number; unknown: number; maxPosts: number }> {
  return withOpsLock(deps.lock, async () => {
    const account = await readyAccount(deps)
    const inputs = runInputs(await deps.project(), o.from ? { onlyPostsNewerThan: o.from, viewOption: 'CHRONOLOGICAL' } : {})
    if (inputs.length === 0) throw new ControlError('No hay grupos de Facebook activos. Agrega o reactiva uno.')
    if (await deps.requests.manualInProgress()) throw new ControlError('Ya hay una extracción manual en curso. Espera a que termine.', 409, undefined, 'busy')
    return launchInputs(deps, account, inputs, { kind: 'manual', from: o.from, to: o.to }, (cost, { leftUsd, cycleEnd }) => {
      const daily = leftUsd / Math.max(1, Math.ceil((Date.parse(cycleEnd ?? '') - Date.now()) / 86_400_000) || 30)
      if (!o.confirm && cost > daily * 2) {
        throw new ControlError(`Esta extracción puede costar hasta $${cost.toFixed(2)}, unas ${Math.round(cost / daily)} veces lo que toca por día ($${daily.toFixed(2)}). Los próximos días se extraerá menos.`, 409, undefined, 'budget_warning')
      }
    })
  })
}

/**
 * Corrida de recuperación de un grupo. Entre que se detectó el hueco y se obtuvo
 * el bloqueo pudo cerrarlo otra corrida, o pausarse el grupo: se comprueba otra
 * vez aquí dentro, para no pagar algo que ya no hace falta.
 */
export async function launchRecovery(deps: LaunchDeps, accountId: string | null, requestId: string, input: RunInput): Promise<{ id: string } | { unknown: true }> {
  return withOpsLock(deps.lock, async () => {
    const account = await readyAccount(deps)
    if (account.id !== accountId) throw new ControlError('la cuenta ya no es la activa')
    if (!(await deps.requests.recoveryStillNeeded(requestId))) throw new ControlError('el hueco ya no necesita recuperación')
    if (await deps.requests.manualInProgress()) throw new ControlError('hay una extracción en curso que puede cubrirlo')
    const taskId = await deps.resolveTaskId(account)
    const control = createApifyControl(account.token, taskId, { fetchImpl: deps.fetchImpl })
    // En pausa no se gasta: el aviso de una corrida vieja no puede lanzar otra.
    if (!(await control.listTaskSchedules()).some((x) => x.enabled)) throw new ControlError('la extracción está en pausa')
    const price = await deps.usdPerPost()
    const { leftUsd } = await assertBudget({
      limits: account.limits,
      control,
      volume: { groups: 1, runs: 1, maxPosts: input.resultsLimit * input.startUrls.length },
      usdPerPost: price,
      committedUsd: await deps.requests.committedUsd(account.id, requestId),
    })
    const cap = capWithin(input, price, leftUsd)
    await deps.requests.setMaxCost(requestId, cap)
    const id = await startRun(account.token, taskId, input, cap, deps.fetchImpl)
    return id ? { id } : { unknown: true }
  })
}
