// ¿Es la misma propiedad? Se decide con varias señales a la vez. El teléfono solo
// nunca basta: una inmobiliaria anuncia muchas propiedades con el mismo.
import { normalizeText, samePhoneKey } from './post-content.ts'

export interface Comparable {
  phone?: string | null
  price?: number | null
  zone?: string | null
  bedrooms?: number | null
  text?: string | null
  /** Huellas visuales de 64 bits en hexadecimal. */
  photos?: string[] | null
}

export type Verdict = 'misma' | 'posible' | 'distinta'
export interface Comparison { verdict: Verdict; reasons: string[] }

/** Bits distintos entre dos huellas. Recomprimir o reescalar una foto cambia muy pocos. */
export function hammingDistance(a: string, b: string): number {
  if (a.length !== b.length) return 64
  let bits = 0
  for (let i = 0; i < a.length; i++) {
    for (let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); x > 0; x &= x - 1) bits++
  }
  return bits
}
const SAME_PHOTO_BITS = 5

export function matchingPhotos(a: string[] | null | undefined, b: string[] | null | undefined): number {
  const free = [...new Set(b ?? [])]
  let n = 0
  for (const x of new Set(a ?? [])) {
    const i = free.findIndex((y) => hammingDistance(x, y) <= SAME_PHOTO_BITS)
    if (i >= 0) { n++; free.splice(i, 1) }
  }
  return n
}

const words = (t: string | null | undefined) => new Set(normalizeText(t).split(' ').filter((w) => w.length > 2))

/** 0 a 1: proporción de palabras compartidas. */
export function textSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const x = words(a); const y = words(b)
  if (x.size < 8 || y.size < 8) return 0 // "Se renta departamento" se parece a todo
  let common = 0
  for (const w of x) if (y.has(w)) common++
  return common / (x.size + y.size - common)
}

const GENERIC = new Set(['mexicali', 'col', 'colonia', 'fracc', 'fraccionamiento', 'residencial', 'priv', 'privada', 'zona', 'del', 'los', 'las'])
export const zoneWords = (z: string | null | undefined) => normalizeText(z).split(' ').filter((w) => (w.length > 2 || /^\d+$/.test(w)) && !GENERIC.has(w)) // "Portales 3" no es "Portales 5"

type Match = 'igual' | 'distinto' | 'desconocido'
export function compareZones(a: Comparable['zone'], b: Comparable['zone']): Match {
  const x = zoneWords(a); const y = zoneWords(b)
  if (x.length === 0 || y.length === 0) return 'desconocido'
  const [short, long] = x.length <= y.length ? [x, new Set(y)] : [y, new Set(x)]
  return short.every((w) => long.has(w)) ? 'igual' : 'distinto'
}
const compareBy = <T>(a: T | null | undefined | '', b: T | null | undefined | '', same: (x: T, y: T) => boolean): Match =>
  a == null || a === '' || b == null || b === '' ? 'desconocido' : same(a as T, b as T) ? 'igual' : 'distinto'

export function compareProperties(a: Comparable, b: Comparable): Comparison {
  const phone = compareBy(samePhoneKey(a.phone), samePhoneKey(b.phone), (x, y) => x === y)
  const price = compareBy(a.price, b.price, (x, y) => Math.abs(x - y) <= 0.02 * Math.max(x, y))
  const zone = compareZones(a.zone, b.zone)
  const rooms = compareBy(a.bedrooms, b.bedrooms, (x, y) => x === y)
  const text = textSimilarity(a.text, b.text)
  const photos = matchingPhotos(a.photos, b.photos)
  const similarText = text >= 0.8
  const reasons = [
    photos > 0 && `${photos} foto(s) iguales`,
    phone === 'igual' && 'mismo teléfono',
    price === 'igual' && 'mismo precio',
    zone === 'igual' && 'misma zona',
    similarText ? 'descripción casi idéntica' : text >= 0.5 && 'descripción parecida',
  ].filter((r): r is string => Boolean(r))
  const result = (verdict: Verdict): Comparison => ({ verdict, reasons })
  const conflict = rooms === 'distinto' || zone === 'distinto' || price === 'distinto'

  if (!conflict && photos >= 2 && (phone === 'igual' || price === 'igual' || zone === 'igual')) return result('misma')
  if (!conflict && similarText && (phone === 'igual' || photos >= 1)) return result('misma')
  // Coincidencias fuertes con algún dato que no cuadra, o sin prueba visual: decide una persona.
  if (photos >= 2) return result('posible')
  if (photos === 1 && zone !== 'distinto' && (phone === 'igual' || price === 'igual' || zone === 'igual')) return result('posible')
  if (!conflict && phone === 'igual' && price === 'igual' && zone === 'igual') return result('posible')
  if (!conflict && (similarText ? price === 'igual' || zone === 'igual' : text >= 0.5 && price === 'igual' && zone === 'igual')) return result('posible')
  // La misma colonia se escribe de muchas formas: con texto, teléfono y precio iguales no basta para separarlas.
  if (rooms !== 'distinto' && similarText && phone === 'igual' && price === 'igual') return result('posible')
  return result('distinta')
}

/** La coincidencia más fuerte entre varias candidatas. */
export function strongestMatch<T extends Comparable>(a: Comparable, candidates: T[]): (Comparison & { match: T }) | null {
  let best: (Comparison & { match: T }) | null = null
  for (const match of candidates) {
    const c = compareProperties(a, match)
    if (c.verdict === 'misma') return { ...c, match }
    if (c.verdict === 'posible' && (!best || c.reasons.length > best.reasons.length)) best = { ...c, match }
  }
  return best
}
