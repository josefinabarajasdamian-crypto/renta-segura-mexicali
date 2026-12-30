// ¿Ya existe esta propiedad? Junta candidatas de todo el catálogo y las juzga el comparador de siempre.
import type { SupabaseClient } from '@supabase/supabase-js'
import { compareProperties, strongestMatch, type Comparison } from '../apify-sync/duplicates.ts'
import { fetchImageBuffer, storedHashes, type FetchImage } from './fingerprints.ts'

export interface ExistingProperty {
  id: string
  whatsapp: string | null
  price: number | null
  zone: string | null
  bedrooms: number | null
  description: string | null
  image_phashes: string[] | null
  images: string[] | null
  needs_review: boolean | null
  status: string
  created_at: string
  posted_at: string | null
  renewed_at: string | null
}
export const EXISTING_COLUMNS = 'id, whatsapp, price, zone, bedrooms, description, image_phashes, images, needs_review, status, created_at, posted_at, renewed_at'
export type Candidate = { phone: string; price: number | null; zone: string | null; bedrooms: number | null; text: string; photos: string[] }
type Match = Comparison & { match: ExistingProperty }

/** `self`: para una propiedad ya guardada; se compara solo con las anteriores, así una pareja no se señala mutuamente. */
export async function findDuplicate(admin: SupabaseClient, candidate: Candidate, fetchImage: FetchImage, self?: { id: string; created_at: string }): Promise<Match | null> {
  const recent = () => {
    const q = admin.from('properties').select(EXISTING_COLUMNS).order('created_at', { ascending: false }).limit(60)
    return self ? q.neq('id', self.id).lte('created_at', self.created_at) : q
  }
  // Las fotos parecidas se buscan en todo el catálogo. Con las reglas nuevas en espera la base
  // no devuelve ninguna, y quedan las de siempre: teléfono, precio y huella idéntica.
  const similar = candidate.photos.length > 0 ? await admin.rpc('similar_photo_properties', { p_hashes: candidate.photos, p_exclude: self?.id ?? null, p_before: self?.created_at ?? null }) : null
  if (similar?.error) console.warn('[huellas] búsqueda parcial:', similar.error.message)
  const ids = (similar?.data ?? []) as string[]
  const queries = [
    // El teléfono se guardó con y sin lada país.
    ...(candidate.phone ? [recent().like('whatsapp', `%${candidate.phone}`)] : []),
    ...(candidate.price !== null ? [recent().eq('price', candidate.price)] : []),
    ...(ids.length > 0 ? [recent().in('id', ids)] : []),
    ...(candidate.photos.length > 0 ? [recent().overlaps('image_phashes', candidate.photos)] : []),
  ]
  const found = new Map<string, ExistingProperty>()
  for (const { data, error } of await Promise.all(queries)) {
    if (error) throw error
    for (const row of (data ?? []) as unknown as ExistingProperty[]) found.set(row.id, { ...row, price: row.price === null ? null : Number(row.price) })
  }
  const candidates = [...found.values()].map((p) => ({ ...p, phone: p.whatsapp, text: p.description, photos: p.image_phashes }))
  // Si una muy parecida todavía espera sus huellas, no se espera a la cola: se calculan ahora.
  const pending = candidates.filter((c) => !c.photos?.length && c.images?.length && compareProperties({ ...candidate, photos: null }, c).reasons.length >= 2).slice(0, 3)
  await Promise.all(pending.map(async (c) => {
    c.photos = await storedHashes(admin, (c.images ?? []).slice(0, 6), fetchImage)
    if (c.photos.length > 0) await admin.from('properties').update({ image_phashes: c.photos }).eq('id', c.id)
  }))
  return strongestMatch(candidate, candidates)
}

/** Compara las que ya tienen todas sus huellas y nadie comparó. Señala; no borra, oculta ni publica. */
export async function compareWaiting(admin: SupabaseClient, deadlineMs: number, fetchImage: FetchImage = fetchImageBuffer): Promise<{ compared: number; duplicates: number }> {
  const total = { compared: 0, duplicates: 0 }
  const { data, error } = await admin.from('properties').select(EXISTING_COLUMNS).eq('photos_state', 'por_comparar').order('created_at', { ascending: true }).limit(100)
  if (error) throw error
  for (const p of (data ?? []) as unknown as ExistingProperty[]) {
    if (Date.now() >= deadlineMs) break
    try {
      const photos = p.image_phashes ?? []
      const match = await findDuplicate(admin, { phone: (p.whatsapp ?? '').slice(-10), price: p.price === null ? null : Number(p.price), zone: p.zone, bedrooms: p.bedrooms, text: p.description ?? '', photos }, fetchImage, p)
      const done = await admin.rpc('finish_photo_check', { p_id: p.id, p_hashes: photos, p_duplicate: match?.match.id ?? null })
      if (done.error) throw done.error
      if (done.data === true) { total.compared++; if (match) total.duplicates++ }
    } catch (err) {
      // Sigue por comparar: se intenta en la próxima vuelta y las demás continúan.
      console.warn('[huellas] sin comparar', p.id, err instanceof Error ? err.message : (err as { message?: string } | null)?.message)
    }
  }
  return total
}
