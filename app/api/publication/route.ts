import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { isPreview } from '@/lib/apify-sync/server'
import { reviewDrafts, saveEvaluations, VERDICTS, type Verdict } from '@/lib/publication/service'

// Simulación de la publicación automática. "evaluar" anota lo que el sistema haría y no publica.
export const dynamic = 'force-dynamic'
export const maxDuration = 30

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
type EvaluationRow = { property_id: string; verdict: Verdict; fingerprint: string }
const isEvaluation = (r: unknown): r is EvaluationRow => {
  const row = r as Partial<EvaluationRow> | null
  return typeof row?.property_id === 'string' && UUID.test(row.property_id) && typeof row.fingerprint === 'string' && VERDICTS.includes(row.verdict as Verdict)
}
const failure = (message: string, status: number) => NextResponse.json({ error: message }, { status })

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return failure('Falta configurar SUPABASE_SERVICE_ROLE_KEY.', 500)
  const body = (await req.json().catch(() => null)) as { action?: unknown; id?: unknown; enabled?: unknown; batch?: unknown; rows?: unknown } | null
  // La vista previa usa la base de producción: ahí solo se mira.
  if (body?.action !== 'evaluar' && isPreview()) return failure('No disponible en vista previa.', 409)
  try {
    if (body?.action === 'evaluar') return NextResponse.json(await reviewDrafts(supabaseAdmin, { record: !isPreview() }))
    if (body?.action === 'guardar') {
      const { rows, batch } = body
      if (!Array.isArray(rows) || rows.length === 0 || rows.length > 50 || !rows.every(isEvaluation) || typeof batch !== 'string' || !UUID.test(batch)) return failure('Evaluaciones no válidas.', 400)
      return NextResponse.json(await saveEvaluations(supabaseAdmin, rows, auth.email, batch))
    }
    if (body?.action === 'revertir' && typeof body.id === 'string' && UUID.test(body.id)) {
      const { data, error } = await supabaseAdmin.rpc('revert_auto_publication', { p_id: body.id, p_by: auth.email })
      if (error) throw error
      return data === true ? NextResponse.json({ ok: true }) : failure('Esa propiedad ya no está publicada por el sistema.', 409)
    }
    if (body?.action === 'automatica' && typeof body.enabled === 'boolean') {
      const { error } = await supabaseAdmin.rpc('set_auto_publication', { p_enabled: body.enabled, p_by: auth.email })
      // P0001: la base explica por qué todavía no se puede encender.
      if (error) return failure(error.code === 'P0001' ? error.message : 'No se pudo cambiar.', error.code === 'P0001' ? 409 : 500)
      return NextResponse.json({ ok: true })
    }
    return failure('Acción no válida.', 400)
  } catch (err) {
    console.error('[publicación]', err instanceof Error ? err.message : (err as { message?: string } | null)?.message)
    return failure('No se pudo revisar la publicación automática.', 500)
  }
}
