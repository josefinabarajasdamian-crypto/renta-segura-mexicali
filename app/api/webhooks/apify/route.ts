import { randomUUID, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { processApifyPosts, summarizeProcessResult, type ApifyPost } from '@/lib/apify-processing'
import { runIncrementalSync } from '@/lib/apify-sync/core'
import {
  createApifySource,
  createGeminiProcessor,
  createSupabaseSyncStore,
  resolveApifyTaskId,
} from '@/lib/apify-sync/adapters'
import { buildSyncConfig, missingWebhookConfig } from '@/lib/apify-sync/config'
import { checkBudget, createApifyControl, enforceBudget, launchBlockReason } from '@/lib/apify-sync/control'
import { resolveApifyProfile } from '@/lib/apify-sync/profiles'

export const maxDuration = 60

// Presupuesto para clasificar con Gemini (15 solicitudes/min en el tier
// gratis). La ingesta de TODO el dataset ocurre antes y no depende de este
// límite: lo que no alcance a clasificarse queda en la cola
// (fb_scraped_posts) y lo toma la siguiente corrida o el botón "Procesar
// pendientes".
const TIME_BUDGET_MS = 30_000

// Comparación en tiempo constante (un !== filtra por tiempo cuántos
// caracteres coinciden).
function isValidSecret(received: string | null, expected: string): boolean {
  if (!received) return false
  const a = Buffer.from(received)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

// Los payloads de prueba (posts arbitrarios en el body) se saltan la
// validación contra la Task de Apify, así que NUNCA se aceptan en
// producción y en otros entornos requieren activarlos explícitamente.
function testPayloadsAllowed(): boolean {
  return process.env.VERCEL_ENV !== 'production' && process.env.APIFY_ALLOW_TEST_PAYLOADS === '1'
}

export async function POST(req: Request) {
  const startedAt = Date.now()

  // Fail-closed: sin la configuración de seguridad completa no se acepta nada.
  const profile = resolveApifyProfile()
  const missing = missingWebhookConfig(profile)
  if (missing.length > 0 || !supabaseAdmin) {
    console.error('Webhook de Apify rechazado: falta configuración', missing)
    return NextResponse.json({ error: 'Webhook no configurado' }, { status: 503 })
  }
  if (!isValidSecret(req.headers.get('x-apify-secret'), profile.webhookSecret)) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Cuerpo de la solicitud inválido' }, { status: 400 })
  }

  const apifyToken = profile.token
  const geminiKey = process.env.GEMINI_API_KEY as string
  const eventData = body?.eventData as { actorRunId?: string } | undefined
  const resource = body?.resource as { id?: string } | undefined
  const apifyRunId = eventData?.actorRunId || resource?.id

  if (apifyRunId) {
    try {
      const taskId = await resolveApifyTaskId(apifyToken, profile.taskId)
      const config = buildSyncConfig(taskId, startedAt + TIME_BUDGET_MS + 5_000)
      // Las recuperaciones cuestan dinero: respetan la pausa y el tope.
      if (config.recovery.enabled) {
        const budget = await checkBudget(process.env, createApifyControl(apifyToken, taskId, { timeoutMs: 5_000 }))
        const blocked = launchBlockReason(process.env, budget)
        if (blocked) {
          console.warn('Recuperación automática omitida:', blocked)
          config.recovery = { ...config.recovery, enabled: false }
        }
      }
      const result = await runIncrementalSync(
        {
          store: createSupabaseSyncStore(supabaseAdmin),
          apify: createApifySource(apifyToken, taskId),
          processor: createGeminiProcessor(supabaseAdmin, geminiKey),
          holder: `${apifyRunId}:${randomUUID()}`,
        },
        { apifyRunId, eventType: typeof body?.eventType === 'string' ? body.eventType : null },
        config,
      )
      if (result.rejected) {
        return NextResponse.json({ error: 'Corrida no autorizada para esta Task' }, { status: 403 })
      }
      // Después de guardar lo extraído: el corte nunca descarta datos pagados.
      const budgetAlert = await enforceBudget(process.env, createApifyControl(apifyToken, taskId))
      if (budgetAlert) console.warn('[apify-presupuesto]', budgetAlert)
      // 5xx → Apify reenvía el webhook (la ingesta es idempotente).
      return NextResponse.json(
        {
          success: !result.retryable,
          skipped: result.skipped,
          reason: result.reason,
          status: result.status,
          kind: result.run_kind,
          new: result.posts_new,
          duplicates: result.posts_duplicate,
          updated: result.posts_updated,
          saved: result.posts_saved,
          geminiRequests: result.gemini_requests,
          backlog: result.backlog_pending,
          recoveryLaunched: result.recovery_launched,
          budgetAlert,
        },
        { status: result.retryable ? 503 : 200 },
      )
    } catch (error) {
      // Supabase o Apify caídos antes de registrar la corrida: 503 para que
      // Apify reintente.
      console.error('Error en webhook de Apify:', error instanceof Error ? error.message : error)
      return NextResponse.json({ error: 'No se pudo procesar el webhook' }, { status: 503 })
    }
  }

  if (!testPayloadsAllowed()) {
    return NextResponse.json({ error: 'Payload no soportado' }, { status: 400 })
  }

  // Modo de prueba manual (solo fuera de producción y con
  // APIFY_ALLOW_TEST_PAYLOADS=1): { "items": [...] } o un post directo.
  let posts: ApifyPost[] = []
  if (Array.isArray(body?.items)) posts = body.items as ApifyPost[]
  else if (typeof body?.text === 'string') posts = [body as ApifyPost]
  if (posts.length === 0) {
    return NextResponse.json({ success: true, message: 'No hay publicaciones que procesar', saved: 0 })
  }
  try {
    const result = await processApifyPosts(posts.slice(0, 20), null, supabaseAdmin, geminiKey, {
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
