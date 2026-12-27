import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'

/** Sesión del operador para las rutas de administración, o la respuesta de error lista para devolver. */
export async function requireAdmin(): Promise<{ email: string; denied?: undefined } | { denied: NextResponse }> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey) {
    return { denied: NextResponse.json({ error: 'Supabase no está configurado.' }, { status: 500 }) }
  }
  const cookieStore = await cookies()
  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      // Solo se lee la sesión para saber quién llama.
      setAll() {},
    },
  })
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { denied: NextResponse.json({ error: 'Sesión expirada', code: 'no_session' }, { status: 401 }) }
  if (!user.email || !isAdminEmail(user.email)) {
    return { denied: NextResponse.json({ error: 'No autorizado', code: 'not_admin' }, { status: 403 }) }
  }
  return { email: user.email }
}
