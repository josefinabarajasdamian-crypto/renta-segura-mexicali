import type { SupabaseClient } from '@supabase/supabase-js'
import { evaluateListing, MIN_SCORE, RULES_VERSION, type Evaluation, type Listing, type Reason } from './quality.ts'

const LISTING_COLUMNS = 'id, title, price, zone, bedrooms, whatsapp, description, images, image_phashes, photos_state, posted_at, import_flags, source_url, status, created_at, renewed_at, needs_review, source'
/** Tope por ciclo: un error de reglas no puede llenar el sitio de golpe. */
export const MAX_AUTO_PER_RUN = 10
export const CARDS_PER_BATCH = 10

type Row = Listing & { needs_review: boolean; source: string | null }
export interface ReviewItem extends Evaluation { id: string; title: string; price: number | null; zone: string | null; twinTitle: string | null }
/** Lo que se enseña para evaluar. A propósito NO lleva la recomendación: la opinión debe ser independiente. */
export interface ReviewCard {
  id: string; fingerprint: string; title: string; price: number | null; zone: string | null; description: string
  images: string[]; whatsapp: string | null; sourceUrl: string | null; postedAt: string | null
}
export const VERDICTS = ['correcta', 'revisar', 'incorrecta'] as const
export type Verdict = (typeof VERDICTS)[number]
export interface Score { right: number; wrong: number; missed: number; held: number; precision: number | null }
export interface Accuracy {
  evaluations: Score
  individual: Score
  bulk: Score
  withoutRecommendation: number
  missedReasons: Partial<Record<Reason, number>>
  /** De las recomendadas evaluadas, cuántas son del historial. */
  historical: number
  /** Publicaciones descartadas al clasificar que se evaluaron, y cuántas sí servían. */
  discarded: { evaluated: number; valid: number }
}
export interface PublicationReview {
  cards: ReviewCard[]
  /** Borradores sin evaluar, incluidas las tarjetas. */
  unevaluated: number
  ready: ReviewItem[]
  exceptions: ReviewItem[]
  accuracy: Accuracy
  automatic: { enabled: boolean; blocker: string | null; minSample: number; minPrecision: number }
  /** Publicadas por el sistema y que siguen en el sitio. */
  published: Array<{ id: string; title: string }>
}

/** Supabase corta en 1000 filas sin avisar: comparar contra medio catálogo escondería repetidas. */
async function readAll<T>(admin: SupabaseClient, table: string, columns: string, key = 'id'): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from(table).select(columns).order(key).range(from, from + 999)
    if (error) throw error
    rows.push(...((data ?? []) as unknown as T[]))
    if ((data?.length ?? 0) < 1000) return rows
  }
}

async function call<T>(admin: SupabaseClient, fn: string, args?: Record<string, unknown>): Promise<T> {
  const { data, error } = await admin.rpc(fn, args)
  if (error) throw error
  return data as T
}

async function readSettings(admin: SupabaseClient) {
  const { data, error } = await admin.from('publication_settings').select('auto_enabled, min_score, min_sample, min_precision').maybeSingle()
  if (error) throw error
  return { enabled: data?.auto_enabled === true, minScore: Number(data?.min_score ?? MIN_SCORE), minSample: Number(data?.min_sample ?? 60), minPrecision: Number(data?.min_precision ?? 0.95) }
}

async function evaluateOnce(admin: SupabaseClient, minScore: number, record: boolean) {
  // Primero la versión: lo que cambie mientras se lee o evalúa hace que no se anote nada.
  const version = record ? await call<string>(admin, 'catalog_version') : null
  const [rows, prints] = await Promise.all([
    readAll<Row>(admin, 'properties', LISTING_COLUMNS),
    readAll<{ url: string; hash: string | null; status: string }>(admin, 'image_fingerprints', 'url, hash, status', 'url'),
  ])
  // Las huellas se leen del registro: están completas aunque la base aún no las haya entregado a las propiedades.
  const print = new Map(prints.map((f) => [f.url, f]))
  const catalog = rows.map((p) => {
    const known = (p.images ?? []).flatMap((u) => print.get(u) ?? [])
    return {
      ...p, price: p.price === null ? null : Number(p.price),
      ...(known.length > 0 ? { image_phashes: known.flatMap((f) => f.hash ?? []), photos_state: known.some((f) => f.status === 'pendiente') ? 'pendiente' : 'lista' } : {}),
    }
  })
  const byId = new Map(catalog.map((p) => [p.id, p]))
  const items: ReviewItem[] = catalog.filter((p) => p.needs_review && p.source === 'apify_facebook').map((p) => {
    const e = evaluateListing(p, catalog, { minScore })
    return { id: p.id, title: p.title, price: p.price, zone: p.zone, ...e, twinTitle: e.twin ? (byId.get(e.twin)?.title ?? null) : null }
  })
  const recorded = record && items.length > 0 && (await call<number | null>(admin, 'record_recommendations', {
    p_catalog: version,
    p_rows: items.map((i) => ({ property_id: i.id, ready: i.ready, score: i.score, reasons: i.reasons, checks: i.checks, rules_version: RULES_VERSION })),
  })) !== null
  return { catalog, items, recorded }
}

/** Si el catálogo cambió a media evaluación, se repite una vez con los datos nuevos. */
async function evaluateDrafts(admin: SupabaseClient, minScore: number, record: boolean) {
  const first = await evaluateOnce(admin, minScore, record)
  return !record || first.recorded || first.items.length === 0 ? first : evaluateOnce(admin, minScore, record)
}

/** Mitad recomendadas y mitad dudosas (las más cercanas a pasar), revueltas para no delatar cuál es cuál. */
function pickCards(items: ReviewItem[]): ReviewItem[] {
  const ready = items.filter((i) => i.ready)
  const doubtful = items.filter((i) => !i.ready).sort((a, b) => a.reasons.length - b.reasons.length || b.score - a.score)
  const half = CARDS_PER_BATCH / 2
  const nReady = Math.min(ready.length, Math.max(half, CARDS_PER_BATCH - doubtful.length))
  return [...ready.slice(0, nReady), ...doubtful.slice(0, CARDS_PER_BATCH - nReady)].sort((a, b) => a.id.localeCompare(b.id))
}

/** Simulación: qué publicaría el sistema. Anota la recomendación; no publica. */
export async function reviewDrafts(admin: SupabaseClient, { record = true } = {}): Promise<PublicationReview> {
  const settings = await readSettings(admin)
  const { catalog, items, recorded } = await evaluateDrafts(admin, settings.minScore, record)
  type Event = { id: number; property_id: string; kind: string; fingerprint: string | null; rules_version: number | null }
  const [events, checks, accuracy, blocker] = await Promise.all([
    readAll<Event>(admin, 'publication_events', 'id, property_id, kind, fingerprint, rules_version'),
    recorded ? readAll<{ property_id: string; fingerprint: string }>(admin, 'publication_checks', 'property_id, fingerprint', 'property_id') : [],
    call<Accuracy>(admin, 'publication_accuracy'),
    call<string | null>(admin, 'auto_publication_blocker'),
  ])
  const lastDecision = new Map(events.filter((e) => e.kind !== 'recomendacion' && e.kind !== 'evaluacion').map((e) => [e.property_id, e.kind]))
  const fingerprints = new Map(checks.map((c) => [c.property_id, c.fingerprint]))
  // Se vuelve a pedir solo si cambió el anuncio o las reglas.
  const done = new Set(events.filter((e) => e.kind === 'evaluacion' && e.rules_version === RULES_VERSION).map((e) => `${e.property_id}:${e.fingerprint}`))
  const waiting = items.filter((i) => fingerprints.has(i.id) && !done.has(`${i.id}:${fingerprints.get(i.id)}`))
  const byId = new Map(catalog.map((p) => [p.id, p]))
  return {
    cards: pickCards(waiting).map((i) => {
      const p = byId.get(i.id) as Row
      return { id: p.id, fingerprint: fingerprints.get(p.id) as string, title: p.title, price: p.price, zone: p.zone, description: p.description ?? '', images: p.images ?? [], whatsapp: p.whatsapp, sourceUrl: p.source_url, postedAt: p.posted_at }
    }),
    unevaluated: waiting.length,
    ready: items.filter((i) => i.ready).sort((a, b) => b.score - a.score),
    exceptions: items.filter((i) => !i.ready).sort((a, b) => a.reasons.length - b.reasons.length || b.score - a.score),
    accuracy,
    automatic: { enabled: settings.enabled, blocker, minSample: settings.minSample, minPrecision: settings.minPrecision },
    published: catalog.filter((p) => !p.needs_review && lastDecision.get(p.id) === 'aprobacion_automatica').map((p) => ({ id: p.id, title: p.title })),
  }
}

/** Guarda varias evaluaciones, cada una por separado. `changed`: anuncios que cambiaron desde que se mostraron. */
export async function saveEvaluations(admin: SupabaseClient, rows: Array<{ property_id: string; verdict: Verdict; fingerprint: string }>, by: string, batch: string) {
  const saved = await call<Array<{ ready: boolean; verdict: Verdict }>>(admin, 'save_evaluations', { p_rows: rows, p_by: by, p_batch: batch })
  return { saved: saved.length, agreed: saved.filter((s) => s.ready === (s.verdict === 'correcta')).length, changed: rows.length - saved.length }
}

/**
 * Al terminar de clasificar: anota qué recomienda el sistema, sin que nadie abra el panel.
 * Solo con `publish` y el interruptor encendido publica; la base vuelve a comprobar cada una.
 */
export async function afterClassification(admin: SupabaseClient, { publish = false } = {}): Promise<number> {
  const settings = await readSettings(admin)
  const { items, recorded } = await evaluateDrafts(admin, settings.minScore, true)
  if (!publish || !settings.enabled || !recorded) return 0
  let published = 0
  for (const item of items.filter((i) => i.ready).slice(0, MAX_AUTO_PER_RUN)) {
    if (await call<boolean>(admin, 'auto_publish_property', { p_id: item.id, p_rules: RULES_VERSION })) published++
  }
  return published
}
