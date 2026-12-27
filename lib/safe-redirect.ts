// Destino tras iniciar sesión. Solo rutas internas: "@otro.com" o "//otro.com"
// llevarían a la persona a un sitio ajeno desde un enlace de Renta Segura.
export function safeRedirectPath(raw: string | null | undefined, fallback = '/dashboard'): string {
  if (!raw || !raw.startsWith('/')) return fallback
  const base = 'https://interno.invalid'
  try {
    const url = new URL(raw, base)
    if (url.origin !== base || url.pathname.startsWith('//')) return fallback
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return fallback
  }
}
