// Saneamiento de campos que Gemini devuelve como `number` pero que en la base
// son columnas `int` (properties.bedrooms / properties.bathrooms).
//
// Defecto RS-005: Gemini devolvió bathrooms = 1.5 ("baño y medio") y la
// inserción falló con `invalid input syntax for type integer: "1.5"`. Como el
// error es determinista, cada reintento fallaba igual y la publicación se
// perdía tras agotar los intentos. Aquí se normaliza SIEMPRE a entero (o null).

/** Máximo razonable de recámaras/baños para una publicación de renta. */
const MAX_ROOMS = 20

/**
 * Convierte a entero para columnas `int`. Redondea al más cercano
 * (1.5 → 2, "baño y medio"); rechaza lo no numérico, negativo o absurdo.
 */
export function toRoomCount(value: unknown): number | null {
  // Number('') es 0: una cadena vacía NO es "0 recámaras", es dato ausente.
  if (typeof value === 'string' && value.trim() === '') return null
  const n = typeof value === 'string' ? Number(value.replace(',', '.').trim()) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) return null
  if (n < 0 || n > MAX_ROOMS) return null
  return Math.round(n)
}

// Sin mención en el anuncio no se afirma nada (antes quedaba "No acepta").
export function petsPolicyFrom(allowsPets: boolean | null | undefined): string | null {
  if (allowsPets === true) return 'Acepta mascotas'
  if (allowsPets === false) return 'No acepta mascotas'
  return null
}
