import { randomUUID } from 'node:crypto'
import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'
import { supabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase-admin'
import { drainQueue } from '@/lib/apify-sync/core'
import {
  createApifySource,
  createGeminiProcessor,
  createSupabaseSyncStore,
  resolveApifyTaskId,
} from '@/lib/apify-sync/adapters'
import { buildSyncConfig } from '@/lib/apify-sync/config'
import { resolveApifyProfile } from '@/lib/apify-sync/profiles'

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
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey) {
    return NextResponse.json({ error: 'Supabase no está configurado.' }, { status: 500 })
  }

  const cookieStore = await cookies()
  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      setAll() {
        // Solo leemos la sesión para verificar quién llama.
      },
    },
  })

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'Sesión expirada', code: 'no_session' }, { status: 401 })
  }
  if (!isAdminEmail(user.email)) {
    return NextResponse.json({ error: 'No autorizado', code: 'not_admin' }, { status: 403 })
  }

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
    // Con el perfil de Apify listo también recupera corridas interrumpidas
    // (re-lee su dataset, sin lanzar extracciones nuevas). Sin él, solo
    // clasifica la cola.
    const { token: apifyToken, taskId: configuredTask } = resolveApifyProfile()
    const taskId =
      apifyToken && configuredTask
        ? await resolveApifyTaskId(apifyToken, configuredTask).catch(() => '')
        : ''
    const stats = await drainQueue(
      {
        store: createSupabaseSyncStore(supabaseAdmin),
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
