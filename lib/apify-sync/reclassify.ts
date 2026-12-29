// Recuperación de publicaciones ya pagadas. Vuelve a leer lo guardado con las reglas
// actuales y devuelve a la cola solo lo que tiene posibilidades: no llama a Apify.
import type { ApifyPost } from '../apify-processing'
import type { StoredDecision } from './core'
import { ageFlags, CLASSIFIER_VERSION, discardWithoutAi, looksLikeRental, mentionsHousing, normalizeText, readPost, type ImportFlag } from './post-content.ts'

/** Por tanda: cabe varias veces en el límite diario gratuito de Gemini. */
export const RECLASSIFY_BATCH = 60

export interface StoredPost {
  id: string
  status: string
  group_key: string | null
  posted_at: string | null
  raw: ApifyPost
  decision: StoredDecision | null
}

export interface RecoveryCandidatePost {
  id: string
  group_key: string | null
  /** alta: hay datos de renta que nadie leyó. posible: hay que mirar las fotos o la compartida. */
  chance: 'alta' | 'posible'
  age: ImportFlag | null
  title: string
}

/** Lo que se descartó con reglas anteriores y hoy no se descartaría sin más. */
export function recoverable(post: StoredPost, now = Date.now()): RecoveryCandidatePost | null {
  if (!['ignored', 'error'].includes(post.status) || (post.decision?.version ?? 1) >= CLASSIFIER_VERSION) return null
  if (post.decision?.by === 'operador' || !post.raw || Object.keys(post.raw).length === 0) return null
  const content = readPost(post.raw)
  if (discardWithoutAi(content)) return null
  const likely = looksLikeRental(content)
  // Con texto propio, la IA ya leyó lo mismo que leería hoy: solo vale la pena si se contradice.
  if (!likely && content.ownText && post.status !== 'error') return null
  // Sin palabras de vivienda solo queda la foto: vale si es un anuncio breve con teléfono ("citas al 686...").
  const flyer = content.photos.length > 0 && content.phones.length > 0 && normalizeText(content.body).length < 120
  if (!likely && !mentionsHousing(content) && !flyer) return null
  return { id: post.id, group_key: post.group_key, chance: likely ? 'alta' : 'posible', age: ageFlags(post.posted_at, content.sharedAt, now)[0] ?? null, title: content.title || content.body.slice(0, 80) }
}

export function planRecovery(posts: StoredPost[], now = Date.now()): RecoveryCandidatePost[] {
  const at = new Map(posts.map((p) => [p.id, Date.parse(p.posted_at ?? '') || 0]))
  return posts.map((p) => recoverable(p, now)).filter((c): c is RecoveryCandidatePost => c !== null)
    .sort((a, b) => Number(b.chance === 'alta') - Number(a.chance === 'alta') || (at.get(b.id) ?? 0) - (at.get(a.id) ?? 0))
}
