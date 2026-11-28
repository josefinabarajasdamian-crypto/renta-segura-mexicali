import { randomUUID, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin, isSupabaseAdminConfigured } from '@/lib/supabase-admin'
import { processApifyPosts, summarizeProcessResult, type ApifyPost } from '@/lib/apify-processing'
import { DEFAULT_SYNC_CONFIG, runIncrementalSync } from '@/lib/apify-sync/core'
import { createApifySource, createGeminiProcessor, createSupabaseSyncStore } from '@/lib/apify-sync/adapters'

// Procesar cada post (imagen + Gemini) uno por uno tardaba más de los 10s
// por default de Vercel y Apify nunca recibía respuesta (quedaba "Unknown").
// Le damos más margen y además procesamos los posts en paralelo.
export const maxDuration = 60

// Presupuesto para clasificar con Gemini (15 solicitudes/min en el tier
// gratis). La ingesta de TODO el dataset ocurre antes y no depende de este
// límite: lo que no alcance a clasificarse queda en la cola
// (fb_scraped_posts) y lo toma la siguiente corrida o el botón "Procesar
// pendientes" — ya no se pierde nada.
const TIME_BUDGET_MS = 30_000

// Comparación en tiempo constante (un !== filtra por tiempo cuántos
// caracteres coinciden).
function isValidSecret(received: string | null): boolean {
  const expected = process.env.APIFY_WEBHOOK_SECRET
  if (!received || !expected) return false
  const a = Buffer.from(received)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

export async function POST(req: Request) {
  const startedAt = Date.now()
  if (!isValidSecret(req.headers.get('x-apify-secret'))) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  const geminiKey = process.env.GEMINI_API_KEY
  if (!geminiKey) {
    return NextResponse.json(
      { error: 'Falta configurar GEMINI_API_KEY en las variables de entorno.' },
      { status: 500 },
    )
  }

  if (!isSupabaseAdminConfigured || !supabaseAdmin) {
    return NextResponse.json(
      {
        error:
          'Falta configurar NEXT_PUBLIC_SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY en las variables de entorno.',
      },
      { status: 500 },
    )
  }

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Cuerpo de la solicitud inválido' }, { status: 400 })
  }

  // Webhook real de Apify (SUCCEEDED / FAILED / TIMED_OUT / ABORTED):
  // extracción incremental con cola, checkpoints e idempotencia.
  const eventData = body?.eventData as { actorRunId?: string } | undefined
  const resource = body?.resource as { id?: string } | undefined
  const apifyRunId = eventData?.actorRunId || resource?.id
  if (apifyRunId) {
    const apifyToken = process.env.APIFY_TOKEN
    if (!apifyToken) {
      return NextResponse.json({ error: 'Falta configurar APIFY_TOKEN.' }, { status: 500 })
    }
    try {
      const result = await runIncrementalSync(
        {
          store: createSupabaseSyncStore(supabaseAdmin),
          apify: createApifySource(apifyToken),
          processor: createGeminiProcessor(supabaseAdmin, geminiKey),
          holder: `${apifyRunId}:${randomUUID()}`,
        },
        { apifyRunId, eventType: typeof body?.eventType === 'string' ? body.eventType : null },
        {
          ...DEFAULT_SYNC_CONFIG,
          // Un id de Task "usuario~nombre" no se puede comparar con actorTaskId.
          expectedTaskId: process.env.APIFY_TASK_ID?.includes('~') ? null : process.env.APIFY_TASK_ID || null,
          processingDeadlineMs: startedAt + TIME_BUDGET_MS + 5_000,
        },
      )
      // 5xx → Apify reenvía el webhook (la ingesta es idempotente).
      return NextResponse.json(
        {
          success: !result.retryable,
          skipped: result.skipped,
          reason: result.reason,
          status: result.status,
          new: result.posts_new,
          duplicates: result.posts_duplicate,
          updated: result.posts_updated,
          saved: result.posts_saved,
          geminiRequests: result.gemini_requests,
          backlog: result.backlog_pending,
        },
        { status: result.retryable ? 503 : 200 },
      )
    } catch (error) {
      // Solo llega aquí si ni siquiera se pudo registrar la corrida
      // (Supabase caído): 503 para que Apify reintente.
      console.error('Error en webhook de Apify:', error instanceof Error ? error.message : error)
      return NextResponse.json({ error: 'No se pudo procesar el webhook' }, { status: 503 })
    }
  }

  try {
    let posts: ApifyPost[] = []

    if (Array.isArray(body?.items)) {
      // Modo de prueba manual: { "items": [ {text, images, ...}, ... ] }
      posts = body.items as ApifyPost[]
    } else if (typeof body?.text === 'string') {
      // Modo de prueba manual: un solo post directo en el body.
      posts = [body as ApifyPost]
    }

    if (posts.length === 0) {
      return NextResponse.json({ success: true, message: 'No hay publicaciones que procesar', saved: 0 })
    }

    // Modo de prueba manual (sin corrida de Apify): flujo directo.
    const result = await processApifyPosts(posts, null, supabaseAdmin, geminiKey, {
      deadlineMs: Date.now() + TIME_BUDGET_MS,
    })
    const remaining = Math.max(posts.length - result.attempted, 0)

    return NextResponse.json({
      success: true,
      message: summarizeProcessResult(result, remaining),
      saved: result.saved,
      duplicates: result.duplicates,
      ignored: result.ignored,
      errors: result.errors,
      remaining,
    })
  } catch (error) {
    console.error('Error en webhook de Apify (modo prueba):', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'No se pudo procesar el webhook' }, { status: 500 })
  }
}
