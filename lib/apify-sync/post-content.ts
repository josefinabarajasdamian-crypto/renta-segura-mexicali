// Lectura completa de una publicación y decisiones que no necesitan IA.
//
// Apify devuelve más que `text`: las fichas de venta de Facebook traen precio,
// título y ubicación en campos aparte, y las compartidas llevan el anuncio dentro
// de `sharedPost`. Leer solo `text` descartaba rentas reales ya pagadas.
//
// Sin dependencias: se prueba con `node --test`.
import type { ApifyAttachment, ApifyPost } from '../apify-processing'

/** Sube al cambiar las reglas o el prompt: lo decidido con una versión anterior se puede volver a evaluar. */
export const CLASSIFIER_VERSION = 2
export const MAX_PHOTOS = 6

export type DiscardReason = 'sin_contenido' | 'articulo' | 'venta' | 'local_comercial' | 'otra_ciudad' | 'sin_relacion'

export interface PostContent {
  /** Texto del anuncio: el propio y, si aporta algo más, el de la publicación compartida. */
  body: string
  ownText: string
  title: string
  location: string
  price: { amount: number; currency: 'MXN' | 'USD' | 'OTRA' } | null
  /** Ficha de vivienda ("3 beds · 2 bath · House"). */
  listing: { bedrooms: number; bathrooms: number; kind: string } | null
  isMarketplace: boolean
  photos: string[]
  phones: string[]
  sharedUrl: string | null
  sharedAt: string | null
}

export function normalizeText(text: string | undefined | null): string {
  if (!text) return ''
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[​-‍﻿]/g, '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[^\p{L}\p{N}$]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

/** Precios de relleno que la gente pone para poder publicar ($1, $123, $1,234, $12,345...). */
const isFiller = (n: number) => n < 100 || '1234567890'.startsWith(String(n)) || /^(\d)\1+$/.test(String(n))

export function parsePrice(raw: string | undefined | null): PostContent['price'] {
  const m = str(raw).match(/^(\D*?)\s*(\d[\d,.]*)/)
  if (!m) return null
  const amount = Number(m[2].replace(/[.,]\d{2}$/, '').replace(/[.,]/g, ''))
  if (!Number.isFinite(amount) || isFiller(amount)) return null
  const symbol = m[1].toUpperCase().trim()
  // Facebook marca los pesos como MX$; un "$" solo suele ser dólares, pero también lo escriben a mano.
  return { amount, currency: symbol === 'MX$' || symbol === 'MXN' ? 'MXN' : symbol === '$' || symbol === '' || symbol === 'US$' ? 'USD' : 'OTRA' }
}

function parseListing(title: string): PostContent['listing'] {
  const m = title.match(/^(\d+)\s*(?:beds?|rec[aá]maras?|habitaci[oó]n(?:es)?)\s*·\s*([\d.]+)\s*(?:baths?|baños?)\s*·\s*(\p{L}+)/iu)
  return m ? { bedrooms: Number(m[1]), bathrooms: Number(m[2]), kind: m[3] } : null
}

/** Celulares mexicanos de 10 dígitos, escritos con o sin espacios, guiones o lada país. */
export function extractPhones(...texts: string[]): string[] {
  const found = new Set<string>()
  for (const text of texts) {
    for (const m of text.normalize('NFKD').matchAll(/(?<![\d$.,])\+?\(?\d(?:[\s().-]{0,2}\d){9,12}(?!\d)/g)) {
      const digits = m[0].replace(/\D/g, '')
      if (digits.length === 10 || (digits.startsWith('52') && digits.length <= 13)) found.add(digits.slice(-10))
    }
  }
  return [...found]
}

export function samePhoneKey(phone: string | null | undefined): string {
  const digits = str(phone).replace(/\D/g, '')
  return digits.length >= 10 ? digits.slice(-10) : ''
}

const photoUrl = (a: ApifyAttachment | undefined) => a?.photo_image?.uri || a?.image?.uri || a?.thumbnail

export function readPost(post: ApifyPost): PostContent {
  const shared = post.sharedPost && typeof post.sharedPost === 'object' ? post.sharedPost : null
  const ownText = str(post.text)
  const sharedText = str(shared?.text)
  const own = normalizeText(ownText)
  const other = normalizeText(sharedText)
  // Al compartir con comentario, Facebook a veces repite el mismo texto en ambos lados.
  const body = !other || own.includes(other) ? ownText : !own || other.includes(own) ? sharedText : `${ownText}\n\n${sharedText}`
  const title = str(post.title) || str(shared?.title)
  const unavailable = /isn't available right now|no est[aá] disponible en este momento/i.test(title)
  const priceText = str(post.price) || str(shared?.price)
  const links = [post.link, post.actionLink?.url, shared?.link, shared?.actionLink?.url].map(str).filter((l) => /whatsapp|wa\.me/i.test(l))
  const attachments = [...(Array.isArray(post.attachments) ? post.attachments : []), ...(Array.isArray(shared?.media) ? shared.media : []), ...(Array.isArray(shared?.attachments) ? shared.attachments : [])]
  const photos = unavailable ? [] : attachments.map(photoUrl).filter((u): u is string => typeof u === 'string' && u.startsWith('https://'))
  return {
    body,
    ownText,
    title: unavailable ? '' : title,
    location: str(post.location) || str(shared?.location),
    price: parsePrice(priceText),
    listing: parseListing(title),
    isMarketplace: Boolean(priceText && title),
    photos: [...new Set(photos)].slice(0, MAX_PHOTOS),
    phones: extractPhones(body, title, ...links.map((l) => l.match(/(?:phone=|wa\.me\/)\+?(\d+)/i)?.[1] ?? '')),
    sharedUrl: str(shared?.url) || null,
    sharedAt: str(shared?.time) || null,
  }
}

// Palabras completas sobre texto normalizado: como subcadenas, "ventanas" contaba como
// venta y "comprobante" como compra. La normalización también lee letras decorativas (𝐑𝐄𝐍𝐓𝐀).
const RENT = /\b(rent(a|as|o|amos|an|ar|ando|e)|arriend[oa]|alquil(er|o|a|an)|roomies?)\b/
const RENT_TERMS = /\b(mensual(es)?|al mes|por mes|deposito)\b/
const SALE = /\b(ventas?|vend(o|e|en|emos)|terrenos?|traspas(o|a|e|an)|compr(o|a|amos)|remat(o|e|a|amos)|enganche|escrituras)\b/
const HOUSING = /\b(casas?|departamentos?|depas?|deptos?|apartamentos?|cuartos?|estudios?|habitacion(es)?|recamaras?|viviendas?|duplex|lofts?|roomies?)\b/
const BUSINESS = /\b(local(es)?|oficinas?|bodegas?|consultorios?|naves? industrial(es)?|edificio completo|tianguis|corporativo|eventos?|posadas?|karaoke)\b/
const WANTED = /\b(busc(o|amos|a|ando)|necesit(o|amos)|solicito|alguien que (rente|traspase))\b/

const OTHER_CITY = /tijuana|ensenada|tecate|rosarito|hermosillo|san luis r|calexico|el centro, ca|dominicana/i
export const isOutsideMexicali = (c: PostContent): boolean => OTHER_CITY.test(c.location) && !/mexicali/i.test(`${c.title} ${c.body}`)
export const mentionsHousing = (c: PostContent): boolean => c.listing !== null || HOUSING.test(normalizeText(`${c.title}\n${c.body}`))

const RENT_RANGE = [1000, 120_000] as const
const looksLikeMonthlyRent = (c: PostContent) => c.price !== null && c.price.currency !== 'OTRA' && c.price.amount >= RENT_RANGE[0] && c.price.amount <= RENT_RANGE[1]

/** null: hay que clasificarla con IA. Solo se descarta aquí lo que no admite duda. */
export function discardWithoutAi(c: PostContent): DiscardReason | null {
  if (!c.body && !c.title && c.photos.length === 0) return 'sin_contenido'
  if (c.price?.currency === 'OTRA') return 'otra_ciudad'
  const text = normalizeText(`${c.title}\n${c.body}`)
  const housing = c.listing !== null || HOUSING.test(text)
  if (c.isMarketplace && !housing && !RENT.test(text) && !WANTED.test(text)) return 'articulo'
  if (!RENT.test(text)) {
    if (c.price && c.price.amount >= 300_000) return 'venta'
    if (SALE.test(text) && !(housing && RENT_TERMS.test(text))) return 'venta'
  }
  if (text && !housing && !RENT.test(text) && !WANTED.test(text) && c.photos.length === 0) return 'sin_relacion'
  return null
}

/**
 * Señales de renta de vivienda que contradicen un "no sirve". Con ellas, un descarte
 * de la IA no es definitivo: pasa a la bandeja de descartes por revisar.
 */
export function looksLikeRental(c: PostContent): boolean {
  if (c.price?.currency === 'OTRA' || isOutsideMexicali(c)) return false
  const text = normalizeText(`${c.title}\n${c.body}`)
  if (BUSINESS.test(text) || (SALE.test(text) && !RENT.test(text))) return false
  if (c.listing && looksLikeMonthlyRent(c)) return true
  return RENT.test(text) && HOUSING.test(text) && (c.photos.length > 0 || c.phones.length > 0 || RENT_TERMS.test(text)) && !(c.price && c.price.amount >= 300_000)
}

export const isSalePost = (c: PostContent): boolean => {
  const text = normalizeText(`${c.title}\n${c.body}`)
  return SALE.test(text) && !RENT.test(text)
}

/** Lo que ve la IA: todos los campos, cada uno con su nombre. */
export function promptText(c: PostContent): string {
  const price = c.price ? `${c.price.amount} ${c.price.currency === 'USD' ? '(moneda sin confirmar)' : c.price.currency}` : null
  const lines = [
    c.title && `Título de la ficha: ${c.title}`,
    price && `Precio de la ficha: ${price}`,
    c.location && `Ubicación de la ficha: ${c.location}`,
    c.body && `Texto de la publicación:\n"""${c.body}"""`,
  ].filter(Boolean)
  return lines.length > 0 ? lines.join('\n') : 'La publicación no trae texto: usa solo las imágenes.'
}

export type ImportFlag = 'recuperada' | 'confirmar_vigencia' | 'posible_vencida' | 'posible_repetida' | 'precio_dudoso' | 'sin_fotos'

/**
 * Antigüedad del anuncio. Una compartida cuenta desde el original: volver a
 * compartir un anuncio de hace meses no prueba que siga disponible.
 */
export function ageFlags(postedAt: string | null | undefined, sharedAt: string | null, now = Date.now()): ImportFlag[] {
  const times = [postedAt, sharedAt].map((v) => Date.parse(v ?? '')).filter(Number.isFinite)
  if (times.length === 0) return ['confirmar_vigencia']
  const days = (now - Math.min(...times)) / 86_400_000
  return days > 30 ? ['posible_vencida'] : days > 7 ? ['confirmar_vigencia'] : []
}
