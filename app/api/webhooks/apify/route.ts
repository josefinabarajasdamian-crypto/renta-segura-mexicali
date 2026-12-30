import { randomUUID, timingSafeEqual } from 'node:crypto'
import { after, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { processApifyPosts, type ApifyPost } from '@/lib/apify-processing'
import { runIncrementalSync } from '@/lib/apify-sync/core'
import {
  createApifySource,
  createGeminiProcessor,
  createSupabaseSyncStore,
  fetchTaskRunUsage,
  resolveApifyTaskId,
  saveRunCosts,
  createGeminiQuota,
} from '@/lib/apify-sync/adapters'
import { buildSyncConfig, missingWebhookConfig } from '@/lib/apify-sync/config'
import { createApifyControl, enforceBudget, maxRunCostUsd } from '@/lib/apify-sync/control'
import { projectVolume } from '@/lib/apify-sync/project'
import { createControlCenter, isPreview } from '@/lib/apify-sync/server'
import { afterClassification } from '@/lib/publication/service'
import { createAccountStore, loadAccount, type ApifyAccount } from '@/lib/apify-sync/accounts'

export const maxDuration = 60

// Presupuesto para clasificar con Gemini (15 solicitudes/min en el tier
// gratis). La ingesta de TODO el dataset ocurre antes y no depende de este
// límite: lo que no alcance a clasificarse queda en la cola
// (fb_scraped_posts) y lo toma la siguiente corrida o el botón "Procesar
// pendientes".
const TIME_BUDGET_MS = 30_000
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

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

  // Cada cuenta tiene su propio webhook (?account=<id>) y su propio secreto; la
  // original usa la URL sin identificador. Se acepta aunque ya no sea la activa:
  // una corrida que termina después del cambio ya se pagó.
  const accountId = new URL(req.url).searchParams.get('account')
  if (accountId !== null && !UUID.test(accountId)) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  let account: ApifyAccount | null
  try {
    account = await loadAccount(supabaseAdmin && createAccountStore(supabaseAdmin), accountId ? { id: accountId } : 'original')
  } catch (err) {
    console.error('Webhook de Apify: no se pudo leer la cuenta', err instanceof Error ? err.message : err)
    return NextResponse.json({ error: 'No se pudo procesar el webhook' }, { status: 503 })
  }
  if (!account) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })

  // Fail-closed: sin la configuración de seguridad completa no se acepta nada.
  const missing = missingWebhookConfig(account)
  if (missing.length > 0 || !supabaseAdmin) {
    console.error('Webhook de Apify rechazado: falta configuración', missing)
    return NextResponse.json({ error: 'Webhook no configurado' }, { status: 503 })
  }
  if (!isValidSecret(req.headers.get('x-apify-secret'), account.webhookSecret)) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Cuerpo de la solicitud inválido' }, { status: 400 })
  }

  const apifyToken = account.token
  const geminiKey = process.env.GEMINI_API_KEY as string
  const eventData = body?.eventData as { actorRunId?: string } | undefined
  const resource = body?.resource as { id?: string } | undefined
  const apifyRunId = eventData?.actorRunId || resource?.id

  if (apifyRunId) {
    try {
      const taskId = await resolveApifyTaskId(apifyToken, account.taskId)
      const config = buildSyncConfig(taskId, startedAt + TIME_BUDGET_MS + 5_000)
      const center = createControlCenter(supabaseAdmin)
      const project = await center.store.project().catch(() => null)
      // Un aviso nunca lanza recuperaciones: los huecos los cubre el plan diario, con
      // su presupuesto y solo si la extracción está activa.
      config.recovery = { ...config.recovery, enabled: false }
      const result = await runIncrementalSync(
        {
          store: createSupabaseSyncStore(supabaseAdmin, account.id),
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
      // Apify conserva solo las corridas recientes: el costo se guarda aquí.
      await fetchTaskRunUsage(apifyToken, taskId, 20)
        .then((usage) => saveRunCosts(supabaseAdmin as NonNullable<typeof supabaseAdmin>, account.id, usage))
        .catch(() => undefined)
      // Después de guardar lo extraído: el corte nunca descarta datos pagados.
      // Una vista previa comparte la cuenta con producción: no la modifica.
      let budgetAlert: string | null = null
      if (!isPreview()) {
        // Primera lectura de su costo: la reserva se libera cuando quede conciliado.
        await center.reconcile(account).catch(() => undefined)
        if (account.isActive || !account.id) {
          if (project?.config.planner_enabled) {
            // Terminó un lote: si el plan de hoy tiene otro, sale ahora. Si falla, el
            // reloj lo retoma en la próxima hora.
            const step = await center.plannerStep().catch(() => null)
            if (step?.state === 'detenido') budgetAlert = step.detail ?? null
          } else {
            const next = project && maxRunCostUsd(projectVolume(project), await center.launch.usdPerPost())
            budgetAlert = await enforceBudget(account.limits, createApifyControl(apifyToken, taskId), next)
          }
        } else if (await center.accounts.pauseIfInactive(account.id).catch(() => false)) {
          budgetAlert = `"${account.label}" no es la cuenta activa: su Schedule se pausó`
        }
      }
      if (budgetAlert) console.warn('[apify-presupuesto]', budgetAlert)
      const admin = supabaseAdmin
      if (!isPreview() && result.posts_saved > 0) after(() => afterClassification(admin).catch((err) => console.warn('[publicación] sin recomendaciones:', err?.message)))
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
    const result = await processApifyPosts(posts.slice(0, 20), supabaseAdmin, geminiKey, createGeminiQuota(supabaseAdmin), {
      deadlineMs: Date.now() + TIME_BUDGET_MS,
    })
    const outcomes: Record<string, number> = {}
    for (const o of result.outcomes.values()) outcomes[o.status] = (outcomes[o.status] ?? 0) + 1
    return NextResponse.json({
      success: true,
      outcomes,
      remaining: Math.max(posts.length - 20, 0),
    })
  } catch (error) {
    console.error('Error en webhook de Apify (modo prueba):', error instanceof Error ? error.message : error)
    return NextResponse.json({ error: 'No se pudo procesar el webhook' }, { status: 500 })
  }
}
