// Reservas de crédito. Cada corrida reserva su costo máximo ANTES de pagarse, y
// la reserva solo se libera cuando el cargo quedó conciliado: la corrida terminó,
// su costo dejó de cambiar y el consumo de la cuenta ya lo refleja. Ni el fin de
// la corrida ni el paso del tiempo la liberan. Solo lee Apify.
import { createApifyCall, createApifyControl, type FetchLike, type MonthlyUsage } from './control.ts'

export interface Reserve {
  id: string
  runId: string | null
  createdAt: string
  /** Último costo visto y desde cuándo no cambia. */
  costUsd: number | null
  costSince: string | null
  /** Consumo ajeno a corridas (almacenamiento…) que ya había al reservar. */
  otherUsd: number
  /** Consumo mensual que informaba Apify al reservar. */
  usageUsd: number
}

/** Consumo mensual que cuenta también lo cobrado que Apify aún no suma. */
export interface AuditedUsage extends MonthlyUsage {
  otherUsd: number
  /** Lo que informa Apify, sin ajustar. */
  reportedUsd: number
}

export interface LedgerStore {
  openReserves(accountId: string): Promise<Reserve[]>
  /** De esas corridas, las que ya pertenecen a alguna solicitud. */
  knownRuns(runIds: string[]): Promise<Set<string>>
  link(id: string, runId: string): Promise<void>
  observeCost(id: string, costUsd: number, at: string): Promise<void>
  settle(ids: string[]): Promise<void>
  /** Comprobado que nunca arrancó. */
  fail(id: string): Promise<void>
}

interface Run {
  id: string
  actorTaskId?: string | null
  status?: string
  startedAt: string
  finishedAt?: string | null
  usageTotalUsd?: number | null
  meta?: { origin?: string }
}

const MIN = 60_000
/** Un costo se da por definitivo si no cambió entre dos lecturas separadas por esto. */
export const STABLE_MS = 10 * MIN
const PAGE = 1000
/** Tolerancia de redondeo entre la suma de corridas y el consumo mensual. */
const EPSILON = 0.002
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'])

/**
 * Concilia las reservas de la cuenta y devuelve su consumo, contando lo que las
 * corridas ya cobraron aunque Apify aún no lo sume. Si algo no se puede leer,
 * lanza: quien llama no gasta.
 */
export async function reconcile(
  store: LedgerStore,
  account: { id: string | null; token: string },
  taskId: string,
  o: { now?: number; fetchImpl?: FetchLike } = {},
): Promise<AuditedUsage> {
  const now = o.now ?? Date.now()
  // Primero el consumo y después las corridas: así lo que falte por reflejarse
  // siempre queda del lado que retiene.
  const usage = await createApifyControl(account.token, taskId, { fetchImpl: o.fetchImpl }).monthlyUsage()
  if (!account.id) return { ...usage, otherUsd: 0, reportedUsd: usage.usedUsd }
  const reserves = await store.openReserves(account.id)
  const body = await createApifyCall(account.token, { fetchImpl: o.fetchImpl })<{ data?: { items?: Run[] } }>(`/actor-runs?limit=${PAGE}&desc=true`)
  const runs = body.data?.items ?? []
  const cycleStart = usage.cycleStart ? Date.parse(usage.cycleStart) : 0

  // Todo lo cobrado en el ciclo, también lo lanzado a mano desde Apify.
  const inCycle = (r: Run) => !r.finishedAt || Date.parse(r.finishedAt) >= cycleStart
  const charged = runs.filter(inCycle).reduce((n, r) => n + (r.usageTotalUsd ?? 0), 0)
  // Lo ajeno a corridas no prueba que una corrida ya esté sumada: se descuenta.
  const current = reserves.filter((r) => Date.parse(r.createdAt) >= cycleStart)
  const other = Math.max(0, ...current.map((r) => r.otherUsd))
  // Apify retira de la lista las corridas viejas: además se exige que el consumo haya
  // subido, desde la reserva más antigua, lo que costaron las corridas posteriores.
  const oldest = current[0]
  const since = oldest ? oldest.usageUsd + runs.filter((r) => Date.parse(r.startedAt) >= Date.parse(oldest.createdAt) - MIN).reduce((n, r) => n + (r.usageTotalUsd ?? 0), 0) : 0
  const reflected = usage.usedUsd + EPSILON >= Math.max(charged + other, since)

  const settled: string[] = []
  for (const reserve of reserves) {
    let run = runs.find((r) => r.id === reserve.runId)
    const created = Date.parse(reserve.createdAt)
    if (!reserve.runId) {
      // Apify no contestó al lanzar. Se busca en su lista; solo si está completa y
      // la corrida no aparece se da por no iniciada.
      const near = runs.filter((r) => r.actorTaskId === taskId && r.meta?.origin === 'API' && Date.parse(r.startedAt) >= created - MIN && Date.parse(r.startedAt) <= created + 5 * MIN)
      const known = near.length > 0 ? await store.knownRuns(near.map((r) => r.id)) : new Set<string>()
      const mine = near.filter((r) => !known.has(r.id))
      const covered = runs.length < PAGE || Date.parse(runs[runs.length - 1].startedAt) < created
      if (mine.length === 0 && covered && now - created > 15 * MIN) await store.fail(reserve.id)
      if (mine.length !== 1) continue
      run = mine[0]
      await store.link(reserve.id, run.id)
    }
    if (!run) {
      // Apify ya no la lista: solo se cierra si su ciclo de facturación terminó.
      if (created + 6 * 60 * MIN < cycleStart) settled.push(reserve.id)
      continue
    }
    if (!TERMINAL.has(run.status ?? '') || typeof run.usageTotalUsd !== 'number') continue
    const same = reserve.costUsd !== null && Math.abs(reserve.costUsd - run.usageTotalUsd) < 1e-6
    if (!same) {
      await store.observeCost(reserve.id, run.usageTotalUsd, new Date(now).toISOString())
      continue
    }
    // Una corrida que trajo algo y figura en cero aún no tiene su cargo.
    const stable = now - Date.parse(reserve.costSince ?? '') >= STABLE_MS && (run.usageTotalUsd > 0 || run.status !== 'SUCCEEDED')
    if (stable && (reflected || !inCycle(run))) settled.push(reserve.id)
  }
  if (settled.length > 0) await store.settle(settled)
  return { ...usage, usedUsd: Math.max(usage.usedUsd, charged), otherUsd: Math.max(0, usage.usedUsd - charged), reportedUsd: usage.usedUsd }
}
