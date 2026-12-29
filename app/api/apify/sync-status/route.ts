import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { fetchTaskRunUsage, loadUsdPerPost, resolveApifyTaskId, saveRunCosts, type TaskRunUsage } from '@/lib/apify-sync/adapters'
import { limitsFromEnv, loadAccount, type ApifyAccount } from '@/lib/apify-sync/accounts'
import { classifyPostgrestError, SYNC_MIGRATION } from '@/lib/apify-sync/schema-check'
import { summarizeApifyUsage } from '@/lib/apify-sync/cost'
import { createApifyControl, evaluateBudget, intervalMinutesFromCron, launchBlockReason, maxRunCostUsd, remainingUsd } from '@/lib/apify-sync/control'
import { activeGroups, projectVolume } from '@/lib/apify-sync/project'
import { createControlCenter, isPreview } from '@/lib/apify-sync/server'
import { gapWarningMs } from '@/lib/sync-gap'

// Supervisión de la extracción incremental (solo operador). Nunca devuelve
// fb_scraped_posts.raw (datos personales): solo conteos y metadatos.
export const dynamic = 'force-dynamic'

const QUEUE_STATUSES = ['pending', 'processing', 'error', 'needs_manual_review'] as const
const DAY_MS = 86_400_000

interface RunRow {
  id: string
  apify_run_id: string
  run_kind: string
  apify_status: string | null
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped'
  started_at: string
  duration_ms: number | null
  posts_extracted: number
  posts_new: number
  posts_duplicate: number
  posts_updated: number
  posts_saved: number
  posts_processed: number
  posts_deferred: number
  gemini_requests: number
  processing_ms: number
  alerts: string[]
}

// Schedule(s) de la Task y consumo del ciclo. Cada parte falla por separado:
// null = Apify no respondió.
async function readApifyControl(account: ApifyAccount) {
  const { limits } = account
  if (!account.ready) return { schedule: null, budget: evaluateBudget(limits, null) }
  try {
    const taskId = await resolveApifyTaskId(account.token, account.taskId)
    const control = createApifyControl(account.token, taskId, { timeoutMs: 8_000 })
    const [schedules, usage] = await Promise.all([
      control.listTaskSchedules().catch(() => null),
      control.monthlyUsage().catch(() => null),
    ])
    const active = schedules?.filter((s) => s.enabled) ?? []
    const shown = active[0] ?? schedules?.[0] ?? null
    return {
      schedule: schedules && {
        enabled: active.length > 0,
        nextRunAt: active.map((s) => s.nextRunAt).filter((d): d is string => Boolean(d)).sort()[0] ?? null,
        count: schedules.length,
        cron: shown?.cron ?? null,
        intervalMinutes: active.length > 1 ? null : intervalMinutesFromCron(shown?.cron),
      },
      budget: evaluateBudget(limits, usage),
    }
  } catch {
    return { schedule: null, budget: evaluateBudget(limits, null) }
  }
}

// Uso facturable real de las corridas de la Task (usageTotalUsd). Si Apify no
// responde, se devuelve null y el panel cae a la estimación por resultados.
async function readApifyUsage(account: ApifyAccount): Promise<TaskRunUsage[] | null> {
  if (!account.ready) return null
  try {
    const taskId = await resolveApifyTaskId(account.token, account.taskId)
    const usage = await fetchTaskRunUsage(account.token, taskId)
    if (supabaseAdmin) await saveRunCosts(supabaseAdmin, account.id, usage)
    return usage
  } catch {
    return null
  }
}

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json({ error: 'Supabase no está configurado.' }, { status: 500 })

  const admin = supabaseAdmin
  const NOT_READY: ApifyAccount = {
    id: null, label: 'no disponible', isOriginal: false, isActive: true, token: '', taskId: '', webhookSecret: '',
    limits: limitsFromEnv(process.env), problems: ['no se pudo leer la cuenta activa'], ready: false,
  }
  const center = createControlCenter(admin, new URL(req.url).origin)
  const account = (await loadAccount(center.store, 'active').catch(() => null)) ?? NOT_READY
  // Con la migración de cuentas aplicada, cada corrida trae su cuenta y su costo.
  const byAccount = account.id !== null
  const requested = new URL(req.url).searchParams.get('account')
  const onlyAccount = byAccount && requested && /^[0-9a-f-]{36}$/i.test(requested) ? requested : null
  // `string` a propósito: con el literal, postgrest-js infiere tipos demasiado profundos.
  const runColumns: string = `${byAccount ? 'account_id, cost_usd, ' : ''}id, apify_run_id, run_kind, apify_status, status, started_at, finished_at, duration_ms, webhook_deliveries, groups_processed, posts_extracted, posts_new, posts_duplicate, posts_updated, posts_discarded, posts_saved, posts_failed, posts_claimed, posts_processed, posts_deferred, processing_ms, gemini_requests, truncated_groups, recovery_launched, backlog_pending, checkpoint_advanced, processing_skipped_reason, alerts, error_messages`
  const since30d = new Date(Date.now() - 30 * DAY_MS).toISOString()
  const [runs, monthRuns, checkpoints, oldestPending, activeRecoveries, { schedule: apifySchedule, budget }, project, apifyUsageRuns, ...queueCounts] = await Promise.all([
    admin
      .from('apify_sync_runs')
      .select(runColumns)
      .order('started_at', { ascending: false })
      .limit(30),
    admin
      .from('apify_sync_runs')
      .select('started_at, status, posts_extracted, posts_new, posts_duplicate, posts_updated, posts_saved, posts_processed, posts_deferred, gemini_requests, processing_ms')
      .gte('started_at', since30d)
      .order('started_at', { ascending: false })
      .limit(5000),
    admin
      .from('fb_group_checkpoints')
      .select(
        'group_key, group_url, group_title, last_success_at, newest_post_at, covered_until, needs_recovery, recovery_from, recovery_attempts, recovery_blocked, status, consecutive_errors, last_error',
      )
      .order('group_title', { ascending: true }),
    admin
      .from('fb_scraped_posts')
      .select('first_seen_at')
      .in('status', ['pending', 'processing'])
      .order('first_seen_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
    admin
      .from('import_requests')
      .select('id', { count: 'exact' })
      .eq('kind', 'recovery')
      .in('status', ['launching', 'linked'])
      .is('completed_at', null)
      .limit(0),
    readApifyControl(account),
    // Los grupos y el volumen salen del proyecto, no de la cuenta.
    (isPreview() ? center.store.project() : center.accounts.project()).catch(() => null),
    readApifyUsage(account),
    ...QUEUE_STATUSES.map((status) =>
      admin.from('fb_scraped_posts').select('id', { count: 'exact' }).eq('status', status).limit(0),
    ),
  ])

  const firstError = [runs, monthRuns, checkpoints, oldestPending, activeRecoveries, ...queueCounts].find((r) => r.error)?.error
  if (firstError) {
    const kind = classifyPostgrestError(firstError)
    if (kind === 'missing_table' || kind === 'missing_column' || kind === 'missing_function') {
      return NextResponse.json(
        {
          error: `Falta aplicar la migración ${SYNC_MIGRATION.id} (o recargar la caché de PostgREST). Abre el diagnóstico del panel para ver los pasos.`,
          code: 'schema_incomplete',
        },
        { status: 503 },
      )
    }
    return NextResponse.json(
      { error: `No se pudo leer el estado de la extracción (${kind}).`, code: kind },
      { status: 500 },
    )
  }

  const queue = Object.fromEntries(QUEUE_STATUSES.map((s, i) => [s, queueCounts[i].count ?? 0])) as Record<
    (typeof QUEUE_STATUSES)[number],
    number
  >
  const all = (monthRuns.data ?? []) as unknown as RunRow[]
  const last24 = all.filter((r) => Date.now() - Date.parse(r.started_at) < DAY_MS)
  const sum = (rows: RunRow[], k: keyof RunRow) => rows.reduce((acc, r) => acc + (Number(r[k]) || 0), 0)
  const recent = (runs.data ?? []) as unknown as RunRow[]
  const lastSuccess = recent.find((r) => r.status === 'succeeded') ?? null
  const lastFailure = recent.find((r) => r.status === 'failed' || r.status === 'partial') ?? null

  const pricePer1000 = Number(process.env.APIFY_PRICE_PER_1000_RESULTS) || 5
  const extracted30d = sum(all, 'posts_extracted')
  const processingSec = sum(last24, 'processing_ms') / 1000
  const geminiReq24 = sum(last24, 'gemini_requests')
  const oldestPendingAt = (oldestPending.data?.first_seen_at as string | undefined) ?? null
  // Un grupo en pausa o eliminado no debe dar avisos.
  const wanted = project && new Set(activeGroups(project).map((g) => g.group_key))
  const volume = project && projectVolume(project)
  // Con el planificador manda Renta Segura: un plan al día.
  const planned = project?.config.planner_enabled === true
  const schedule = planned ? { enabled: true, nextRunAt: null, count: 1, cron: null, intervalMinutes: 1440 } : apifySchedule
  const cps = ((checkpoints.data ?? []) as Array<{ group_key: string }>).filter((c) => !wanted || wanted.has(c.group_key)) as Array<{ group_key: string; needs_recovery: boolean; recovery_blocked: boolean; consecutive_errors: number }>

  // Estado general
  const backlogThreshold = Number(process.env.APIFY_BACKLOG_ALERT) || 100
  const reasons: string[] = []
  let health: 'ok' | 'atencion' | 'critico' | 'sin_datos' = recent.length === 0 ? 'sin_datos' : 'ok'
  const escalate = (level: 'atencion' | 'critico', why: string) => {
    reasons.push(why)
    if (health === 'critico') return
    health = level
  }
  if (recent.length > 0) {
    const lastSuccessAge = lastSuccess ? Date.now() - Date.parse(lastSuccess.started_at) : Infinity
    // Al menos 2 h, o más si el Schedule corre con menos frecuencia.
    const staleMs = Math.max(2 * 3_600_000, gapWarningMs(recent, schedule?.intervalMinutes))
    if (schedule?.enabled && lastSuccessAge > staleMs) escalate('critico', `Más de ${Math.round(staleMs / 3_600_000)} h sin una extracción exitosa con el Schedule activo`)
    if (recent.slice(0, 3).length === 3 && recent.slice(0, 3).every((r) => r.status === 'failed')) escalate('critico', 'Últimas 3 corridas fallidas')
    // Con un presupuesto fijo se toma una muestra de los grupos muy activos: que quede algo sin leer es lo previsto.
    if (!planned && cps.some((c) => c.recovery_blocked)) escalate('critico', 'Grupos bloqueados para recuperación automática')
    if (!planned && cps.some((c) => c.needs_recovery)) escalate('atencion', 'Grupos con hueco pendiente de recuperar')
    if (cps.some((c) => c.consecutive_errors > 0)) escalate('atencion', 'Grupos con errores consecutivos')
    if (queue.pending + queue.processing > backlogThreshold) escalate('atencion', 'Cola por encima del umbral')
    if (queue.error > 0) escalate('atencion', 'Publicaciones con error definitivo')
    if (oldestPendingAt && Date.now() - Date.parse(oldestPendingAt) > 2 * 3_600_000) escalate('atencion', 'Pendientes con más de 2 h')
  }

  if (!account.ready) escalate('critico', `Cuenta de Apify no lista: ${account.problems.join(', ')}`)
  if (budget.status === 'excedido') escalate('critico', 'Tope mensual de Apify alcanzado')
  if (budget.status === 'cerca') escalate('atencion', 'Consumo de Apify por encima del 80% del tope')
  if (budget.status === 'invalido') escalate('atencion', 'APIFY_MONTHLY_BUDGET_USD no es válido')
  if (schedule && schedule.count > 1) escalate('atencion', `Hay ${schedule.count} Schedules para la misma Task`)

  // El filtro por cuenta solo afecta la tabla: el estado general mira todas.
  let shownRuns = recent
  if (onlyAccount) {
    const { data } = await admin
      .from('apify_sync_runs')
      .select(runColumns)
      .eq('account_id', onlyAccount)
      .order('started_at', { ascending: false })
      .limit(30)
    shownRuns = (data ?? []) as unknown as RunRow[]
  }

  // Después de guardar los costos de Apify, para usar los más recientes.
  const usdPerPost = await loadUsdPerPost(admin)

  return NextResponse.json({
    health,
    healthReasons: reasons,
    lastSuccessAt: lastSuccess?.started_at ?? null,
    lastFailureAt: lastFailure?.started_at ?? null,
    schedule, // null = no se pudo consultar Apify
    control: {
      account: account.label,
      accountId: account.id,
      accountReady: account.ready,
      budget,
      volume,
      defaultLimit: project?.config.input.resultsLimit ?? null,
      plannerEnabled: planned,
      runHour: project?.config.run_hour ?? null,
      usdPerPost,
      maxRunCostUsd: maxRunCostUsd(volume, usdPerPost),
      remainingUsd: remainingUsd(budget),
      launchBlocked: launchBlockReason(account.limits, budget),
      writable: account.ready && process.env.VERCEL_ENV !== 'preview',
    },
    last24h: {
      runs: last24.length,
      extracted: sum(last24, 'posts_extracted'),
      received: sum(last24, 'posts_new') + sum(last24, 'posts_updated'),
      processed: sum(last24, 'posts_processed'),
      duplicatesAvoided: sum(last24, 'posts_duplicate'),
      saved: sum(last24, 'posts_saved'),
      geminiRequests: geminiReq24,
      geminiPerRun: last24.length ? +(geminiReq24 / last24.length).toFixed(1) : 0,
      geminiPerMinute: processingSec > 0 ? +((geminiReq24 / processingSec) * 60).toFixed(1) : 0,
    },
    apifyCost: {
      // Costo REAL (uso facturable de Apify) cuando está disponible; null si Apify no respondió.
      real: apifyUsageRuns ? summarizeApifyUsage(apifyUsageRuns) : null,
      // Estimación anterior por tarifa por resultado: solo como respaldo.
      pricePer1000,
      extracted30d,
      estimated30dUsd: +((extracted30d / 1000) * pricePer1000).toFixed(2),
      // Proyección a 96 corridas/día con el promedio de resultados por corrida.
      projectedMonthlyUsdAt15min: all.length
        ? +(((sum(all, 'posts_extracted') / all.length) * 2880 * pricePer1000) / 1000).toFixed(2)
        : null,
    },
    oldestPendingAt,
    activeRecoveries: activeRecoveries.count ?? 0,
    queue,
    runs: shownRuns,
    checkpoints: cps,
  })
}
