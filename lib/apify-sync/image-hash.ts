// Huella visual (dHash de 64 bits): compara el brillo de píxeles vecinos en una
// miniatura de 9x8. Reconoce la misma foto aunque Facebook la recomprima.
export async function perceptualHash(image: Uint8Array): Promise<string | null> {
  try {
    const { default: sharp } = await import('sharp')
    const px = await sharp(image, { limitInputPixels: 50_000_000 }).grayscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer()
    let bits = ''
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += px[y * 9 + x] > px[y * 9 + x + 1] ? '1' : '0'
    // Una imagen lisa (fondo de color, archivo vacío) coincidiría con cualquier otra lisa.
    const ones = bits.replace(/0/g, '').length
    return ones < 6 || ones > 58 ? null : bits.replace(/.{4}/g, (n) => parseInt(n, 2).toString(16))
  } catch {
    return null
  }
}
