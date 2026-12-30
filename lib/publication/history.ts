// Qué habría recomendado el sistema el día que llegó un anuncio que ya se decidió. Se usa
// para medir la precisión con el historial, sin tocar los anuncios.
import type { ApifyPost } from '../apify-processing'
import { ageFlags, readPost } from '../apify-sync/post-content.ts'
import { evaluateListing, type Evaluation, type Listing } from './quality.ts'

export interface ImportedPost { raw: ApifyPost; posted_at: string | null; first_seen_at: string; recovered: boolean }

/** Por qué un caso no sirve para medir. null: sirve. */
export type Unusable = 'fotos_perdidas' | 'precio_modificado'

export function unusableReason(p: Listing, post: ImportedPost): Unusable | null {
  const original = readPost(post.raw)
  // Traía fotos y no se conservaron: el sistema de hoy las habría guardado y aquí parecería incompleto.
  if (original.photos.length > 0 && !p.images?.length) return 'fotos_perdidas'
  // El borrador se pudo corregir al aprobarlo; el texto original no cambia. Sin el precio en él no se sabe cuál era.
  if (p.price != null && original.price?.amount !== p.price) {
    const numbers = [...`${original.title} ${original.body}`.normalize('NFKC').matchAll(/\d[\d,. ]*\d|\d/g)].map((m) => Number(m[0].replace(/[.,]\d{2}$/, '').replace(/\D/g, '')))
    if (!numbers.some((n) => n === p.price || n * 1000 === p.price)) return 'precio_modificado'
  }
  return null
}

/** `catalog`: todo lo guardado; aquí se deja solo lo que ya existía cuando llegó. */
export function evaluateAsImported(p: Listing, post: ImportedPost, catalog: Listing[], minScore?: number): Evaluation {
  const now = Date.parse(post.first_seen_at)
  // Los avisos de hoy no valen: algunos se pusieron después. Se reconstruyen los de ese día.
  const import_flags: string[] = [...ageFlags(post.posted_at, readPost(post.raw).sharedAt, now), ...(post.recovered ? ['recuperada'] : [])]
  return evaluateListing({ ...p, import_flags }, catalog.filter((o) => o.id === p.id || Date.parse(o.created_at) < now), { now, minScore })
}
