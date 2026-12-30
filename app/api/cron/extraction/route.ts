import { createHash } from 'node:crypto'
import { after, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { afterClassification } from '@/lib/publication/service'
import { createControlCenter, drainPending, isPreview } from '@/lib/apify-sync/server'

// Lo llama el reloj de Supabase (fire_extraction_tick) solo cuando hay algo que
// hacer. No usa claves fijas: cada llamada trae un pase de un solo uso que la base
// comprueba y quema.
export const dynamic = 'force-dynamic'
export const maxDuration = 60
const DRAIN_UNTIL_MS = 40_000

export async function POST(req: Request) {
  const startedAt = Date.now()
  if (isPreview() || !supabaseAdmin) return NextResponse.json({ error: 'No disponible' }, { status: 409 })
  const body = (await req.json().catch(() => null)) as { token?: unknown } | null
  if (typeof body?.token !== 'string' || body.token.length > 200) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const { data: purpose, error } = await supabaseAdmin.rpc('consume_extraction_tick', { p_token: body.token })
  if (error) return NextResponse.json({ error: 'No disponible' }, { status: 503 })
  // Prueba del reloj: llegar hasta aquí era todo. No consulta Apify ni lanza nada.
  if (purpose === 'prueba') return NextResponse.json({ state: 'prueba' })
  if (purpose !== 'trabajo') return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  let step: { state: string; detail?: string }
  try {
    step = await createControlCenter(supabaseAdmin).plannerStep()
  } catch (err) {
    // Ocupado o Apify sin responder: el reloj vuelve a llamar en una hora.
    step = { state: 'error', detail: err instanceof Error ? err.message : 'error' }
  }
  // Bitácora del planificador; si no se puede guardar, el trabajo sigue.
  const logged = await supabaseAdmin.from('extraction_ticks').update({ result: step }).eq('token_hash', createHash('sha256').update(body.token).digest('hex'))
  if (logged.error) console.warn('[planificador] sin bitácora:', logged.error.message)
  const geminiKey = process.env.GEMINI_API_KEY
  const queue = geminiKey ? await drainPending(supabaseAdmin, geminiKey, startedAt + DRAIN_UNTIL_MS, 'reloj').catch(() => null) : null
  console.info('[planificador]', step, { procesadas: queue?.posts_processed ?? null, pendientes: queue?.backlog_pending ?? null })
  // Después de responder: un fallo o una demora aquí no afecta a la extracción.
  const admin = supabaseAdmin
  after(() => afterClassification(admin, { publish: true }).then(
    (n) => { if (n > 0) console.info('[publicación automática]', { publicadas: n }) },
    (err) => console.warn('[publicación] sin recomendaciones:', err?.message),
  ))
  return NextResponse.json({ ...step, processed: queue?.posts_processed ?? 0 })
}
