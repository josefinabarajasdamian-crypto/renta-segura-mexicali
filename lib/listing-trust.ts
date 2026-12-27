// Qué puede afirmar el sitio sobre un anuncio. "Verificado" solo si a esa cuenta
// se le comprobó la identidad (profiles.is_verified) y el anuncio es suyo: uno
// copiado de Facebook nunca lo está, aunque lo haya importado alguien verificado.

export type ListingTrust = 'verificado' | 'facebook' | 'sin-verificar'

export function listingTrust(
  listing: { source?: string | null },
  owner?: { isVerified: boolean } | null,
): ListingTrust {
  if (listing.source) return 'facebook'
  return owner?.isVerified ? 'verificado' : 'sin-verificar'
}

/**
 * Política de mascotas publicable. La importación guardaba "No acepta" cuando el
 * anuncio simplemente no lo mencionaba; en los importados ese valor no es un dato.
 */
export function publicPetsPolicy(listing: { source?: string | null; petsPolicy?: string }): string | undefined {
  if (listing.source === 'apify_facebook' && listing.petsPolicy === 'No acepta') return undefined
  return listing.petsPolicy
}

/** "3 recámaras, 1 baño" solo con lo que se conoce; undefined si no hay ningún dato. */
export function roomsLabel(listing: { bedrooms?: number; bathrooms?: number }): string | undefined {
  const parts: string[] = []
  if (listing.bedrooms) parts.push(`${listing.bedrooms} ${listing.bedrooms === 1 ? 'recámara' : 'recámaras'}`)
  if (listing.bathrooms) parts.push(`${listing.bathrooms} ${listing.bathrooms === 1 ? 'baño' : 'baños'}`)
  return parts.length > 0 ? parts.join(', ') : undefined
}

// Fotos de muestra que se guardaban como si fueran de la propiedad cuando no había ninguna.
const STOCK_IMAGE = /^\/images\//

export function realImages(images: string[]): string[] {
  return images.filter((src) => src && !STOCK_IMAGE.test(src))
}

/** Solo enlaces de Facebook por https; el dato viene del scraper y termina en un href. */
export function facebookPostUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const ok = parsed.protocol === 'https:' && (host === 'facebook.com' || host.endsWith('.facebook.com'))
    return ok ? parsed.toString() : null
  } catch {
    return null
  }
}

/** Presupuesto de una solicitud: los importados son un número suelto ("6000"), los demás texto libre. */
export function budgetLabel(budget: string | null | undefined): string | null {
  const text = budget?.trim()
  if (!text) return null
  return /^\d+(\.\d+)?$/.test(text) ? `$${Number(text).toLocaleString('es-MX')} MXN` : text
}
