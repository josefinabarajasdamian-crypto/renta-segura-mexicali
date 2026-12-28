import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { controlFailure, createControlCenter, isPreview } from '@/lib/apify-sync/server'

// Pausa, frecuencia y máximo general (solo operador). Se guardan en la
// configuración del proyecto y se llevan a la cuenta activa. Reactivar pasa por
// /api/apify/accounts (activate_resume), con todas sus comprobaciones.
export const maxDuration = 60

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (isPreview()) return NextResponse.json({ error: 'El control de Apify está deshabilitado en las vistas previas.' }, { status: 409 })
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  const { accounts } = createControlCenter(supabaseAdmin, new URL(req.url).origin)
  const body = (await req.json().catch(() => null)) as { action?: unknown; hours?: unknown; limit?: unknown; confirm?: unknown } | null
  const confirm = body?.confirm === true
  try {
    const run = {
      pause: () => accounts.pauseActive(),
      set_interval: () => accounts.setInterval(body?.hours, confirm, auth.email),
      set_limit: () => accounts.setDefaultLimit(body?.limit, confirm, auth.email),
    }[String(body?.action)]
    if (!run) return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
    const result = await run()
    console.info('[apify-control]', { action: body?.action, hours: body?.hours, limit: body?.limit, by: auth.email })
    return NextResponse.json({ success: true, ...result })
  } catch (err) {
    return controlFailure('apify-control', err)
  }
}
