// Caducidad de las publicaciones del directorio público.
//
// Un anuncio de renta se renta en pocas semanas; sin una regla, el directorio
// se llena de anuncios viejos que ya no están disponibles. Una propiedad se
// muestra públicamente mientras:
//   - su estado NO sea "Rentado", y
//   - tenga menos de PUBLIC_LISTING_DAYS días desde su publicación original
//     (fecha de Facebook, o de creación) o desde su última renovación, lo que
//     sea más reciente.
// Las ocultas NO se borran: el operador (o el dueño de la propiedad) las
// puede renovar/reactivar y vuelven a mostrarse.

export const PUBLIC_LISTING_DAYS = 30
const DAY_MS = 86_400_000

export interface ExpiryInput {
  status: string
  createdAt: string
  postedAt?: string | null
  renewedAt?: string | null
}

export type HiddenReason = 'rentada' | 'vencida'

function time(iso: string | null | undefined): number {
  if (!iso) return NaN
  const t = new Date(iso).getTime()
  return Number.isFinite(t) ? t : NaN
}

/** Momento desde el que cuenta la vigencia: lo más reciente entre publicación (o creación) y renovación. */
export function listingAnchor(p: ExpiryInput): number {
  const published = Number.isFinite(time(p.postedAt)) ? time(p.postedAt) : time(p.createdAt)
  const renewed = time(p.renewedAt)
  if (!Number.isFinite(published)) return Number.isFinite(renewed) ? renewed : NaN
  return Number.isFinite(renewed) ? Math.max(published, renewed) : published
}

/** Días que le quedan de vigencia (negativo si ya venció). NaN si la fecha no es válida. */
export function daysLeft(p: ExpiryInput, now: number = Date.now()): number {
  const anchor = listingAnchor(p)
  if (!Number.isFinite(anchor)) return NaN
  return PUBLIC_LISTING_DAYS - (now - anchor) / DAY_MS
}

/** Por qué NO se muestra públicamente, o null si se muestra. Fecha inválida → se muestra (no se oculta por datos rotos). */
export function hiddenReason(p: ExpiryInput, now: number = Date.now()): HiddenReason | null {
  if (p.status === 'Rentado') return 'rentada'
  const left = daysLeft(p, now)
  return Number.isFinite(left) && left <= 0 ? 'vencida' : null
}

export function isPubliclyVisible(p: ExpiryInput, now: number = Date.now()): boolean {
  return hiddenReason(p, now) === null
}
