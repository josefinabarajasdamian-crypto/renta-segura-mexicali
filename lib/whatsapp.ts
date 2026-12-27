// Teléfonos de contacto. Los importados se guardan como venían en el anuncio
// ("686 162 7696" → "6861627696"); wa.me exige el código de país, así que sin
// normalizar el botón abría un número inválido.

// Números de relleno que la app guardaba cuando faltaba el teléfono, y los de los
// anuncios de ejemplo: no son del anunciante, nunca deben usarse como contacto.
const PLACEHOLDER_NUMBERS = new Set([
  '526861112233',
  '526860000000',
  '526861234567',
  '526862345678',
  '526863456789',
])

/** Número listo para wa.me (52 + 10 dígitos, o 1 + 10 para EE. UU.), o null si no es usable. */
export function normalizeWhatsapp(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '').replace(/^00/, '')
  let result: string | null = null
  if (digits.length === 10) result = `52${digits}`
  else if (digits.length === 12 && digits.startsWith('52')) result = digits
  // Formatos antiguos de celular en México: 521 + 10 y 044/045 + 10.
  else if (digits.length === 13 && digits.startsWith('521')) result = `52${digits.slice(3)}`
  else if (digits.length === 13 && /^04[45]/.test(digits)) result = `52${digits.slice(3)}`
  else if (digits.length === 11 && digits.startsWith('1')) result = digits
  // Dos teléfonos pegados ("686… / 686…"): se usa el primero.
  else if (digits.length === 20) result = `52${digits.slice(0, 10)}`
  return result && !PLACEHOLDER_NUMBERS.has(result) ? result : null
}

export function whatsappLink(raw: string | null | undefined, message: string): string | null {
  const phone = normalizeWhatsapp(raw)
  return phone ? `https://wa.me/${phone}?text=${encodeURIComponent(message)}` : null
}
