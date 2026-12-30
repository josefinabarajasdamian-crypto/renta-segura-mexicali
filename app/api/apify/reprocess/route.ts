import { after, NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase-admin'
import { reviewOldDrafts } from '@/lib/apify-processing'
import { drainPending, isPreview } from '@/lib/apify-sync/server'
import { afterClassification } from '@/lib/publication/service'

// Procesa la cola de publicaciones ya extraídas (fb_scraped_posts) que
// siguen pendientes: no vuelve a raspar Facebook (no gasta resultados de
// Apify), solo cuota de Gemini. Reemplaza al antiguo "reprocesar el último
// dataset": con la cola incremental, todo lo extraído ya está guardado y
// deduplicado, así que basta con drenarla. Usa el mismo lock que el
// webhook, así que nunca compite con una corrida en curso.
export const maxDuration = 60
const TIME_BUDGET_MS = 30_000

export async function POST() {
  const startedAt = Date.now()
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied

  const geminiKey = process.env.GEMINI_API_KEY
  if (!geminiKey) {
    return NextResponse.json({ error: 'Falta configurar GEMINI_API_KEY en las variables de entorno.' }, { status: 500 })
  }
  if (!isSupabaseAdminConfigured || !supabaseAdmin) {
    return NextResponse.json(
      { error: 'Falta configurar NEXT_PUBLIC_SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY en las variables de entorno.' },
      { status: 500 },
    )
  }

  try {
    const stats = await drainPending(supabaseAdmin, geminiKey, startedAt + TIME_BUDGET_MS, 'manual')

    if (stats.processing_skipped_reason) {
      return NextResponse.json({
        success: true,
        message: `No se procesó nada: ${stats.processing_skipped_reason}. Intenta de nuevo en un minuto.`,
        backlog: stats.backlog_pending,
      })
    }

    const backlog = stats.backlog_pending ?? 0
    let message = `${stats.posts_saved} guardada(s) como borrador, ${stats.posts_duplicate} duplicada(s), ${stats.posts_discarded} descartada(s)`
    if (stats.posts_failed > 0) message += `, ${stats.posts_failed} con error (se reintentarán)`
    // La causa se dice en claro: no es un fallo de las publicaciones ni se pierde nada.
    const waiting = stats.error_messages.find((e) => /^(Gemini|Límite)/.test(e))
    if (waiting) message += `. ${waiting}: lo pendiente espera su turno y se conserva`
    message += backlog > 0 ? `. Quedan ${backlog} pendiente(s).` : '. Cola vacía.'

    // Borradores anteriores a las reglas de repetidas: se comparan una vez y solo se señalan.
    const drafts = isPreview() ? null : await reviewOldDrafts(supabaseAdmin).catch((err) => {
      console.error('Error comparando borradores:', err instanceof Error ? err.message : err)
      return null
    })
    if (drafts?.reviewed) message += ` ${drafts.reviewed} borrador(es) anteriores comparados, ${drafts.flagged} con posible repetida.`

    const admin = supabaseAdmin
    if (!isPreview()) after(() => afterClassification(admin).catch((err) => console.warn('[publicación] sin recomendaciones:', err?.message)))
    return NextResponse.json({ success: true, message, ...stats })
  } catch (error) {
    console.error('Error procesando la cola de Apify:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'No se pudo procesar la cola' }, { status: 500 })
  }
}
