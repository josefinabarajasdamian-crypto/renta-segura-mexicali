// Fechas de publicación mostradas al público.
//
// Defecto RS-006: el Muro de Demandas mostraba "Hace X" calculado con la fecha
// en que el anuncio se GUARDÓ en la base (created_at), no con la fecha original
// de Facebook (posted_at): un anuncio de hace tres semanas, importado hoy,
// aparecía como "Hace instantes". Las propiedades no mostraban ninguna fecha.

const DAY_MS = 86_400_000

/** "Hace 5 min", "Hace 3 horas", "Ayer", "Hace 12 días". Cadena vacía si la fecha no es válida. */
export function formatRelativeTime(iso: string, now: number = Date.now()): string {
  const time = new Date(iso).getTime()
  if (!Number.isFinite(time)) return ''
  const minutes = Math.floor((now - time) / 60000)
  if (minutes < 1) return 'Hace instantes' // incluye fechas ligeramente futuras por desfase de reloj
  if (minutes < 60) return `Hace ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `Hace ${hours} ${hours === 1 ? 'hora' : 'horas'}`
  const days = Math.floor(hours / 24)
  if (days === 1) return 'Ayer'
  return `Hace ${days} días`
}

/** Fecha original del anuncio (Facebook) si existe; si no, la de creación. */
export function publicationDate(item: { postedAt?: string | null; createdAt: string }): string {
  const posted = item.postedAt
  return posted && Number.isFinite(new Date(posted).getTime()) ? posted : item.createdAt
}

/**
 * Texto de fecha de publicación: relativo hasta 30 días ("Hace 3 días"); después,
 * fecha absoluta ("12 jul 2026"), porque "Hace 130 días" es difícil de interpretar.
 */
export function formatPublished(
  item: { postedAt?: string | null; createdAt: string },
  now: number = Date.now(),
): string {
  const iso = publicationDate(item)
  const time = new Date(iso).getTime()
  if (!Number.isFinite(time)) return ''
  if (now - time >= 30 * DAY_MS) {
    return new Date(time).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'America/Tijuana' })
  }
  return formatRelativeTime(iso, now)
}

/**
 * Ordena de la publicación más reciente a la más antigua, usando la fecha
 * original del anuncio (postedAt) con respaldo a la de creación. Orden estable:
 * a igualdad, la más recientemente guardada primero. No modifica el arreglo
 * recibido.
 */
export function sortByPublicationDesc<T extends { postedAt?: string | null; createdAt: string }>(items: readonly T[]): T[] {
  const time = (iso: string) => {
    const t = new Date(iso).getTime()
    return Number.isFinite(t) ? t : 0
  }
  return [...items].sort((a, b) => {
    const diff = time(publicationDate(b)) - time(publicationDate(a))
    return diff !== 0 ? diff : time(b.createdAt) - time(a.createdAt)
  })
}
