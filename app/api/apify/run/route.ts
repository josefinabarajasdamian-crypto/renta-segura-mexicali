import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { launchManual } from '@/lib/apify-sync/launch'
import { controlFailure, createControlCenter, isPreview } from '@/lib/apify-sync/server'

export const maxDuration = 60
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// Extracción manual de los grupos activos con la cuenta activa. El webhook avisa
// cuando termina. Con "from" (YYYY-MM-DD) se pide solo lo posterior; "to" se
// guarda como referencia del lote: nada se descarta por fecha, lo extraído ya se
// pagó y entra a la cola deduplicada.
export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (isPreview()) return NextResponse.json({ error: 'Las extracciones están deshabilitadas en las vistas previas.' }, { status: 409 })
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  // Sin body también es válido: usa la ventana de la configuración.
  const body = (await req.json().catch(() => null)) as { from?: string; to?: string; confirm?: boolean } | null
  const date = (v: unknown) => (typeof v === 'string' && DATE_RE.test(v) ? v : undefined)
  const from = date(body?.from)
  try {
    const { launch } = createControlCenter(supabaseAdmin, new URL(req.url).origin)
    const r = await launchManual(launch, { from, to: date(body?.to), confirm: body?.confirm === true })
    const what = `hasta ${r.maxPosts} publicaciones, las más recientes${from ? ` desde ${from}` : ''}`
    return NextResponse.json({
      success: true,
      message:
        r.unknown > 0
          ? 'Apify no confirmó si la extracción arrancó. No la repitas: si arrancó, aparecerá sola en unos minutos.'
          : `Extracción iniciada: ${what}. Puede tardar uno o dos minutos en terminar.`,
    })
  } catch (err) {
    return controlFailure('apify-extraccion', err)
  }
}
