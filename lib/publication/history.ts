// Qué habría recomendado el sistema el día que llegó un anuncio que ya se decidió. Se usa
// para medir la precisión con el historial, sin tocar los anuncios.
//
// El borrador pudo corregirse al aprobarlo; la publicación original no cambia. Por eso todo
// sale de la original, y del borrador solo se acepta lo que ella respalda.
import type { ApifyPost } from '../apify-processing'
import { zoneWords } from '../apify-sync/duplicates.ts'
import { ageFlags, normalizeText, readPost, type PostContent } from '../apify-sync/post-content.ts'
import { evaluateListing, type Evaluation, type Listing } from './quality.ts'

export interface ImportedPost { raw: ApifyPost; posted_at: string | null; first_seen_at: string; recovered: boolean }

/** Por qué un caso no sirve para medir. */
export type Unusable = 'fotos_perdidas' | 'fotos_sin_huella' | 'precio_sin_respaldo' | 'ubicacion_sin_respaldo'

const ROOMS: Record<string, number> = { un: 1, una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 }
const textOf = (c: PostContent) => normalizeText(`${c.title}\n${c.location}\n${c.body}`)

function backsPrice(c: PostContent, price: number): boolean {
  if (c.price?.amount === price) return true
  const numbers = [...`${c.title} ${c.body}`.normalize('NFKC').matchAll(/\d[\d,. ]*\d|\d/g)].map((m) => Number(m[0].replace(/[.,]\d{2}$/, '').replace(/\D/g, '')))
  return numbers.some((n) => n === price || n * 1000 === price)
}

/** Una letra distinta en palabras largas: el anuncio decía "CAMLANARIO" y la IA guardó "Campanario". */
function sameWord(a: string, b: string): boolean {
  if (a === b) return true
  if (Math.min(a.length, b.length) < 6 || Math.abs(a.length - b.length) > 1) return false
  let i = 0
  while (i < a.length && a[i] === b[i]) i++
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i) || a.slice(i) === b.slice(i + 1)
}

function backsRooms(c: PostContent, rooms: number): boolean {
  if (c.listing?.bedrooms === rooms) return true
  return [...textOf(c).matchAll(/\b(\d|un|una|uno|dos|tres|cuatro|cinco|seis) (?:amplias? |amplios? )?(?:recamaras?|rec|habitacion(?:es)?|cuartos?|dormitorios?)\b/g)].some((m) => (ROOMS[m[1]] ?? Number(m[1])) === rooms)
}

/** El anuncio como llegó, y qué datos del borrador no aparecen en la publicación. */
export function asImported(p: Listing, post: ImportedPost): { listing: Listing; unusable: Unusable[] } {
  const c = readPost(post.raw)
  const words = textOf(c).split(' ')
  const unusable: Unusable[] = []
  // Traía fotos y no se conservaron: hoy se habrían guardado, y aquí parecería incompleto.
  if (c.photos.length > 0 && !p.images?.length) unusable.push('fotos_perdidas')
  if (p.images?.length && !p.image_phashes?.length) unusable.push('fotos_sin_huella')
  if (p.price != null && !backsPrice(c, p.price)) unusable.push('precio_sin_respaldo')
  if (!zoneWords(p.zone).every((w) => words.some((x) => sameWord(w, x)))) unusable.push('ubicacion_sin_respaldo')
  return {
    unusable,
    listing: {
      ...p,
      title: c.title,
      description: c.body,
      whatsapp: c.phones[0] ?? '',
      // Sin respaldo no se afirma: "desconocido" nunca ayuda a pasar por distinta de otra.
      bedrooms: p.bedrooms != null && backsRooms(c, p.bedrooms) ? p.bedrooms : null,
      source_url: typeof post.raw.url === 'string' ? post.raw.url : null,
      posted_at: post.posted_at,
      // Los avisos de hoy no valen: algunos se pusieron después. Se reconstruyen los de ese día.
      import_flags: [...ageFlags(post.posted_at, c.sharedAt, Date.parse(post.first_seen_at)), ...(post.recovered ? ['recuperada'] : [])],
      status: 'Disponible',
      renewed_at: null,
    },
  }
}

/**
 * `catalog`: lo que se conoce de cada propiedad, con la fecha en que llegó. Solo cuenta lo que
 * ya había llegado; lo que llegó a la vez también, porque no se sabe cuál se procesó antes.
 */
export function evaluateAsImported(imported: Listing, post: ImportedPost, catalog: Array<Listing & { arrived_at: string }>, minScore?: number): Evaluation {
  const now = Date.parse(post.first_seen_at)
  return evaluateListing(imported, catalog.filter((o) => o.id !== imported.id && Date.parse(o.arrived_at) <= now), { now, minScore })
}
