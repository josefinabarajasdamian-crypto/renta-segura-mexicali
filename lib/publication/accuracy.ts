// ¿Cuánto acierta el sistema? Cada decisión humana se compara con lo último que el
// sistema había recomendado ANTES de ella.
export type EventKind = 'recomendacion' | 'aprobacion_individual' | 'aprobacion_bloque' | 'aprobacion_automatica' | 'aprobacion_sin_origen' | 'descarte' | 'reversion'
export interface PublicationEvent { id: number; property_id: string; kind: EventKind; ready: boolean | null; rules_version: number | null }

export interface Score {
  /** Decisiones con una recomendación previa. */
  compared: number
  /** Recomendadas que la persona aprobó / descartó. */
  right: number
  wrong: number
  /** Aprobadas que el sistema había mandado a revisión: prudencia de más, no un error publicado. */
  missed: number
  /** right / (right + wrong). null si no hay nada que medir. */
  precision: number | null
}
export interface Accuracy { individual: Score; bulk: Score; withoutRecommendation: number; automatic: number; reverted: number; enough: boolean }

/** Menos recomendaciones revisadas una a una que esto no dicen nada fiable. */
export const MIN_SAMPLE = 30

export function measureAccuracy(events: PublicationEvent[], version: number): Accuracy {
  const empty = () => ({ compared: 0, right: 0, wrong: 0, missed: 0, precision: null as number | null })
  const individual = empty()
  const bulk = empty()
  const last = new Map<string, PublicationEvent>()
  let withoutRecommendation = 0
  let automatic = 0
  let reverted = 0
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    if (e.kind === 'recomendacion') { last.set(e.property_id, e); continue }
    if (e.kind === 'aprobacion_automatica') { automatic++; continue }
    if (e.kind === 'reversion') { reverted++; continue }
    if (e.kind === 'aprobacion_sin_origen') continue
    const advice = last.get(e.property_id)
    if (!advice || advice.rules_version !== version) { withoutRecommendation++; continue }
    const score = e.kind === 'aprobacion_bloque' ? bulk : individual
    score.compared++
    if (e.kind === 'descarte') { if (advice.ready) score.wrong++ }
    else if (advice.ready) score.right++
    else score.missed++
  }
  for (const s of [individual, bulk]) if (s.right + s.wrong > 0) s.precision = s.right / (s.right + s.wrong)
  return { individual, bulk, withoutRecommendation, automatic, reverted, enough: individual.right + individual.wrong >= MIN_SAMPLE }
}
