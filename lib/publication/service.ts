import type { SupabaseClient } from '@supabase/supabase-js'
import { measureAccuracy, type Accuracy, type PublicationEvent } from './accuracy.ts'
import { evaluateListing, MIN_SCORE, RULES_VERSION, type Evaluation, type Listing } from './quality.ts'

const LISTING_COLUMNS = 'id, title, price, zone, bedrooms, whatsapp, description, images, image_phashes, posted_at, import_flags, source_url, status, created_at, renewed_at, needs_review, source'
const EVENT_COLUMNS = 'id, property_id, kind, ready, rules_version'
/** Tope por ciclo: un error de reglas no puede llenar el sitio de golpe. */
export const MAX_AUTO_PER_RUN = 10

type Row = Listing & { needs_review: boolean; source: string | null }
export interface ReviewItem extends Evaluation { id: string; title: string; price: number | null; zone: string | null; twinTitle: string | null }
export interface PublicationReview {
  ready: ReviewItem[]
  exceptions: ReviewItem[]
  accuracy: Accuracy
  automatic: { enabled: boolean; blocker: string | null }
  /** Publicadas por el sistema y que siguen en el sitio. */
  published: Array<{ id: string; title: string }>
}

/** Supabase corta en 1000 filas sin avisar: comparar contra medio catálogo escondería repetidas. */
async function readAll<T>(admin: SupabaseClient, table: string, columns: string): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from(table).select(columns).order('id').range(from, from + 999)
    if (error) throw error
    rows.push(...((data ?? []) as unknown as T[]))
    if ((data?.length ?? 0) < 1000) return rows
  }
}

async function readSettings(admin: SupabaseClient) {
  const { data, error } = await admin.from('publication_settings').select('auto_enabled, min_score').maybeSingle()
  if (error) throw error
  return { enabled: data?.auto_enabled === true, minScore: Number(data?.min_score ?? MIN_SCORE) }
}

async function evaluateDrafts(admin: SupabaseClient, minScore: number, record: boolean) {
  const catalog = (await readAll<Row>(admin, 'properties', LISTING_COLUMNS)).map((p) => ({ ...p, price: p.price === null ? null : Number(p.price) }))
  const byId = new Map(catalog.map((p) => [p.id, p]))
  const items: ReviewItem[] = catalog.filter((p) => p.needs_review && p.source === 'apify_facebook').map((p) => {
    const e = evaluateListing(p, catalog, { minScore })
    return { id: p.id, title: p.title, price: p.price, zone: p.zone, ...e, twinTitle: e.twin ? (byId.get(e.twin)?.title ?? null) : null }
  })
  if (record && items.length > 0) {
    const { error } = await admin.rpc('record_recommendations', {
      p_rows: items.map((i) => ({ property_id: i.id, ready: i.ready, score: i.score, reasons: i.reasons, checks: i.checks, rules_version: RULES_VERSION })),
    })
    if (error) throw error
  }
  return { catalog, items }
}

/** Simulación: qué publicaría el sistema. Anota la recomendación; no publica. */
export async function reviewDrafts(admin: SupabaseClient, { record = true } = {}): Promise<PublicationReview> {
  const settings = await readSettings(admin)
  const { catalog, items } = await evaluateDrafts(admin, settings.minScore, record)
  const events = await readAll<PublicationEvent>(admin, 'publication_events', EVENT_COLUMNS)
  const blocker = await admin.rpc('auto_publication_blocker')
  if (blocker.error) throw blocker.error
  const lastDecision = new Map(events.filter((e) => e.kind !== 'recomendacion').map((e) => [e.property_id, e.kind]))
  return {
    ready: items.filter((i) => i.ready).sort((a, b) => b.score - a.score),
    exceptions: items.filter((i) => !i.ready).sort((a, b) => a.reasons.length - b.reasons.length || b.score - a.score),
    accuracy: measureAccuracy(events, RULES_VERSION),
    automatic: { enabled: settings.enabled, blocker: (blocker.data as string | null) ?? null },
    published: catalog.filter((p) => !p.needs_review && lastDecision.get(p.id) === 'aprobacion_automatica').map((p) => ({ id: p.id, title: p.title })),
  }
}

/** Solo hace algo con el interruptor encendido, y la base vuelve a comprobar cada propiedad. */
export async function autoPublishReady(admin: SupabaseClient): Promise<number> {
  const settings = await readSettings(admin)
  if (!settings.enabled) return 0
  const { items } = await evaluateDrafts(admin, settings.minScore, true)
  let published = 0
  for (const item of items.filter((i) => i.ready).slice(0, MAX_AUTO_PER_RUN)) {
    const { data, error } = await admin.rpc('auto_publish_property', { p_id: item.id })
    if (error) throw error
    if (data === true) published++
  }
  return published
}
