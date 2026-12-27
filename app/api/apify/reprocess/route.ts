import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase-admin'
import { drainQueue } from '@/lib/apify-sync/core'
import {
  createApifySource,
  createGeminiProcessor,
  createSupabaseSyncStore,
  resolveApifyTaskId,
} from '@/lib/apify-sync/adapters'
import { buildSyncConfig } from '@/lib/apify-sync/config'
import { createAccountStore, loadAccount } from '@/lib/apify-sync/accounts'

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
    // Con la cuenta activa lista también recupera corridas interrumpidas
    // (re-lee su dataset, sin lanzar extracciones nuevas). Sin él, solo
    // clasifica la cola.
    const account = await loadAccount(createAccountStore(supabaseAdmin), 'active').catch(() => null)
    const apifyToken = account?.token ?? ''
    const configuredTask = account?.taskId
    const taskId =
      apifyToken && configuredTask
        ? await resolveApifyTaskId(apifyToken, configuredTask).catch(() => '')
        : ''
    const stats = await drainQueue(
      {
        store: createSupabaseSyncStore(supabaseAdmin, account?.id),
        apify: createApifySource(apifyToken, taskId),
        processor: createGeminiProcessor(supabaseAdmin, geminiKey),
        holder: `manual:${randomUUID()}`,
      },
      buildSyncConfig(taskId, startedAt + TIME_BUDGET_MS),
    )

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
    message += backlog > 0 ? `. Quedan ${backlog} pendiente(s).` : '. Cola vacía.'

    return NextResponse.json({ success: true, message, ...stats })
  } catch (error) {
    console.error('Error procesando la cola de Apify:', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'No se pudo procesar la cola' }, { status: 500 })
  }
}
