import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { ControlError } from '@/lib/apify-sync/control'
import { controlFailure, createControlCenter, isPreview } from '@/lib/apify-sync/server'

// Pausa, hora del plan diario y máximo de las extracciones manuales (solo
// operador). Se guardan en la configuración del proyecto. Reactivar pasa por
// /api/apify/accounts (activate_resume), con todas sus comprobaciones.
export const maxDuration = 60

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (isPreview()) return NextResponse.json({ error: 'El control de Apify está deshabilitado en las vistas previas.' }, { status: 409 })
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  const admin = supabaseAdmin
  const { accounts, baseUrl } = createControlCenter(supabaseAdmin, new URL(req.url).origin)
  const body = (await req.json().catch(() => null)) as { action?: unknown; hour?: unknown; limit?: unknown } | null
  try {
    const run = {
      pause: () => accounts.pauseActive(),
      set_hour: () => accounts.setRunHour(body?.hour, auth.email),
      set_limit: () => accounts.setDefaultLimit(body?.limit, auth.email),
      test_clock: async () => {
        const { error } = await admin.rpc('request_extraction_clock_test', { p_url: baseUrl })
        if (error) throw new ControlError(error.code === '55000' ? 'El reloj no está instalado en Supabase (pg_cron y pg_net).' : 'No se pudo iniciar la prueba del reloj.', 502)
        return { message: 'Prueba en camino.' }
      },
    }[String(body?.action)]
    if (!run) return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
    const result = await run()
    console.info('[apify-control]', { action: body?.action, hour: body?.hour, limit: body?.limit, by: auth.email })
    return NextResponse.json({ success: true, ...result })
  } catch (err) {
    return controlFailure('apify-control', err)
  }
}
