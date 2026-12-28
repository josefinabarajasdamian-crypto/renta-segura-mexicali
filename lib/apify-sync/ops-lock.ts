// Un solo cambio a la vez sobre las cuentas y sus lanzamientos: activar,
// conectar, sincronizar grupos, extraer a mano y recuperar huecos. Reutiliza el
// bloqueo con caducidad de la extracción (acquire_apify_sync_lock).
import { randomUUID } from 'node:crypto'
import { ControlError } from './control.ts'

export const OPS_LOCK = 'apify-account-ops'
/** Mayor que maxDuration (60 s): si la función muere, el bloqueo se libera solo. */
const TTL_SECONDS = 90

export interface LockStore {
  acquireLock(name: string, holder: string, ttlSeconds: number): Promise<boolean>
  releaseLock(name: string, holder: string): Promise<void>
}

export async function withOpsLock<T>(store: LockStore, work: (holder: string) => Promise<T>, waitMs = 3_000): Promise<T> {
  const holder = randomUUID()
  const deadline = Date.now() + waitMs
  while (!(await store.acquireLock(OPS_LOCK, holder, TTL_SECONDS))) {
    if (Date.now() >= deadline) throw new ControlError('Hay otra operación de Apify en curso. Espera un momento y vuelve a intentarlo.', 409, undefined, 'busy')
    await new Promise((done) => setTimeout(done, 250))
  }
  try {
    return await work(holder)
  } finally {
    await store.releaseLock(OPS_LOCK, holder).catch(() => undefined)
  }
}
