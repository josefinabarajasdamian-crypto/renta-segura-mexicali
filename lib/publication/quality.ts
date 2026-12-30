// ¿Un borrador podría publicarse sin que nadie lo mire? Reglas fijas sobre datos ya
// guardados: no consulta IA ni descarga fotos. Ante cualquier duda, decide una persona.
import { compareZones, matchingPhotos, strongestMatch, zoneWords } from '../apify-sync/duplicates.ts'
import { ageFlags, normalizeText, samePhoneKey } from '../apify-sync/post-content.ts'
import { hiddenReason } from '../listing-expiry.ts'
import { facebookPostUrl } from '../listing-trust.ts'

/** Sube al cambiar las reglas: la precisión se mide por versión. */
export const RULES_VERSION = 1
export const MIN_SCORE = 80

export interface Listing {
  id: string
  title: string
  price: number | null
  zone: string | null
  bedrooms: number | null
  whatsapp: string | null
  description: string | null
  images: string[] | null
  image_phashes: string[] | null
  /** 'pendiente': falta la huella de alguna foto. */
  photos_state?: string | null
  posted_at: string | null
  import_flags: string[] | null
  source_url: string | null
  status: string
  created_at: string
  renewed_at: string | null
}

export const REASONS = {
  recuperada: 'Recuperada del historial',
  antigua: 'Más de 7 días o sin fecha',
  revertida: 'Ya se retiró una vez del sitio',
  no_disponible: 'El texto dice que aún no está, o ya no está, disponible',
  sin_precio: 'Sin precio confiable',
  precio_fuera_de_rango: 'Precio fuera de lo normal para una renta',
  precio_por_persona: 'El precio puede ser por persona o habitación',
  ubicacion_generica: 'Sin colonia o fraccionamiento',
  sin_fotos: 'Sin fotos',
  pocas_fotos: 'Menos de 2 fotos distintas',
  fotos_sin_comparar: 'Sus fotos no tienen huella para comparar',
  descripcion_corta: 'Descripción muy corta',
  sin_contacto: 'Sin WhatsApp ni enlace a Facebook',
  posible_repetida: 'Posible repetida',
  parecida_sin_confirmar: 'Se parece a otra de la zona y faltan fotos para compararlas',
  puntuacion_baja: 'Puntuación insuficiente',
} as const
export type Reason = keyof typeof REASONS

export interface Check { name: string; points: number; max: number; detail: string }
export interface Evaluation {
  ready: boolean
  score: number
  reasons: Reason[]
  checks: Check[]
  /** Anuncio con el que coincide o al que se parece. */
  twin: string | null
}

const PRICE_RANGE = [2000, 80_000] as const
const PER_PERSON = /\b(?:por|x) (?:persona|estudiantes?|alumn[oa]s?|habitacion|cuarto|recamara|cama)\b|\bcada (?:persona|estudiante|alumn[oa])\b|\bro+m+(?:ies?|y|ates?)\b|\bcompartir\b|\b(?:casa|departamento|depa|cuarto|habitacion) compartid[oa]\b/
const UNAVAILABLE = /\bproximamente\b|\bya (?:se |esta )?(?:rento|rentad[oa])\b|\bapartad[oa]\b|\bno disponible\b/

function distinctPhotos(hashes: string[]): number {
  const kept: string[] = []
  for (const h of hashes) if (matchingPhotos([h], kept) === 0) kept.push(h)
  return kept.length
}

const comparable = (p: Listing) => ({ id: p.id, phone: p.whatsapp, price: p.price, zone: p.zone, bedrooms: p.bedrooms, text: p.description, photos: p.image_phashes })

/** Misma colonia, precio cercano y recámaras compatibles, pero sin fotos en ambos lados que lo aclaren. Las vencidas no estorban: ya no se ven. */
function unresolvedLookalike(a: Listing, b: Listing): boolean {
  if ([a, b].every((p) => p.image_phashes?.length && p.photos_state !== 'pendiente')) return false
  if (a.bedrooms != null && b.bedrooms != null && a.bedrooms !== b.bedrooms) return false
  if (a.price == null || b.price == null || Math.abs(a.price - b.price) > 0.2 * Math.max(a.price, b.price)) return false
  return compareZones(a.zone, b.zone) === 'igual'
}

/** `catalog`: todas las propiedades guardadas, también las vencidas y los demás borradores. */
export function evaluateListing(p: Listing, catalog: Listing[], { now = Date.now(), minScore = MIN_SCORE } = {}): Evaluation {
  const reasons = new Set<Reason>()
  const checks: Check[] = []
  const check = (name: string, max: number, points: number, detail: string) => { checks.push({ name, max, points, detail }) }
  const flags = new Set(p.import_flags ?? [])
  const text = normalizeText(`${p.title}\n${p.description ?? ''}`)

  if (flags.has('recuperada')) reasons.add('recuperada')
  if (flags.has('revertida')) reasons.add('revertida')
  if (UNAVAILABLE.test(text)) reasons.add('no_disponible')

  if (p.price == null || flags.has('precio_dudoso')) reasons.add('sin_precio')
  else if (p.price < PRICE_RANGE[0] || p.price > PRICE_RANGE[1]) reasons.add('precio_fuera_de_rango')
  if (PER_PERSON.test(text)) reasons.add('precio_por_persona')
  const priceOk = !reasons.has('sin_precio') && !reasons.has('precio_fuera_de_rango')
  check('Precio', 20, !priceOk ? 0 : reasons.has('precio_por_persona') ? 10 : 20, p.price == null ? 'No detectado' : `$${p.price.toLocaleString('es-MX')}`)

  const located = zoneWords(p.zone).length > 0
  if (!located) reasons.add('ubicacion_generica')
  check('Ubicación', 15, located ? 15 : 0, p.zone || 'No indicada')

  const total = p.images?.length ?? 0
  const different = distinctPhotos(p.image_phashes ?? [])
  if (total === 0 || flags.has('sin_fotos')) reasons.add('sin_fotos')
  else if (different === 0 || p.photos_state === 'pendiente') reasons.add('fotos_sin_comparar')
  else if (different < 2) reasons.add('pocas_fotos')
  check('Fotos', 25, reasons.has('sin_fotos') ? 0 : different >= 4 ? 25 : different >= 2 ? 18 : 5, `${total} guardada(s), ${different} distinta(s)`)

  const length = (p.description ?? '').trim().length
  if (length < 40) reasons.add('descripcion_corta')
  check('Descripción', 15, length >= 150 ? 15 : length >= 40 ? 10 : 0, `${length} caracteres`)

  const whatsapp = samePhoneKey(p.whatsapp) !== ''
  const facebook = facebookPostUrl(p.source_url) !== null
  if (!whatsapp && !facebook) reasons.add('sin_contacto')
  check('Contacto', 15, whatsapp ? 15 : facebook ? 12 : 0, whatsapp ? 'WhatsApp' : facebook ? 'Publicación de Facebook' : 'Ninguno')

  const old = ageFlags(p.posted_at, null, now).length > 0 || flags.has('confirmar_vigencia') || flags.has('posible_vencida')
  if (old) reasons.add('antigua')
  const days = Math.floor((now - Date.parse(p.posted_at ?? '')) / 86_400_000)
  check('Antigüedad', 10, old ? 0 : days <= 3 ? 10 : 7, Number.isFinite(days) ? `${Math.max(0, days)} día(s)` : 'Sin fecha')

  const others = catalog.filter((o) => o.id !== p.id)
  const match = strongestMatch(comparable(p), others.map(comparable))
  const lookalike = match ? undefined : others.find((o) => unresolvedLookalike(p, o) && hiddenReason({ status: o.status, createdAt: o.created_at, postedAt: o.posted_at, renewedAt: o.renewed_at }, now) === null)
  if (match || flags.has('posible_repetida')) reasons.add('posible_repetida')
  else if (lookalike) reasons.add('parecida_sin_confirmar')

  const score = checks.reduce((sum, c) => sum + c.points, 0)
  if (reasons.size === 0 && score < minScore) reasons.add('puntuacion_baja')
  return { ready: reasons.size === 0, score, reasons: [...reasons], checks, twin: match?.match.id ?? lookalike?.id ?? null }
}
