import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { createAccountStore, loadAccount } from '@/lib/apify-sync/accounts'
import { loadUsdPerPost, resolveApifyTaskId } from '@/lib/apify-sync/adapters'
import {
  budgetWarning,
  ControlError,
  createApifyControl,
  evaluateBudget,
  FALLBACK_USD_PER_POST,
  intervalMinutesFromCron,
  isIntervalHours,
  isResultsLimit,
  launchBlockReason,
} from '@/lib/apify-sync/control'

// Pausa, reactivación, frecuencia y volumen del Schedule de Apify (solo operador).
// Modifica recursos reales de la cuenta activa, por eso solo responde a una
// acción explícita del panel. Nunca crea ni elimina nada.
export const maxDuration = 30

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied

  // Las vistas previas comparten la cuenta de Apify con producción.
  if (process.env.VERCEL_ENV === 'preview') {
    return NextResponse.json({ error: 'El control de Apify está deshabilitado en las vistas previas.' }, { status: 409 })
  }

  const body = (await req.json().catch(() => null)) as { action?: unknown; hours?: unknown; limit?: unknown; confirm?: unknown } | null
  const action = body?.action
  if (action !== 'pause' && action !== 'resume' && action !== 'set_interval' && action !== 'set_limit') {
    return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
  }

  try {
    const account = await loadAccount(supabaseAdmin && createAccountStore(supabaseAdmin), 'active')
    if (!account?.ready) {
      return NextResponse.json(
        { error: `La cuenta activa de Apify no está lista: ${account?.problems.join(', ') ?? 'no hay ninguna activa'}` },
        { status: 409 },
      )
    }
    const taskId = await resolveApifyTaskId(account.token, account.taskId)
    const control = createApifyControl(account.token, taskId, { timeoutMs: 20_000 })

    if (action === 'set_interval') {
      if (!isIntervalHours(body?.hours)) return NextResponse.json({ error: 'Frecuencia no válida' }, { status: 400 })
      const result = await control.setInterval(body.hours)
      // Los valores anteriores quedan en el log para poder revertir.
      console.info('[apify-control]', { action, account: account.label, ...result })
      return NextResponse.json({
        success: true,
        message: `Frecuencia: cada ${body.hours} h, ventana de ${result.current.window}. Antes: ${result.previous.cron} con ventana ${result.previous.window ?? 'sin definir'}.`,
        ...result,
      })
    }

    if (action === 'set_limit') {
      if (!isResultsLimit(body?.limit)) return NextResponse.json({ error: 'Cantidad no válida' }, { status: 400 })
      const result = await control.setResultsLimit(body.limit)
      console.info('[apify-control]', { action, account: account.label, ...result })
      return NextResponse.json({
        success: true,
        message: `Máximo por grupo: ${result.current} publicaciones por corrida. Antes: ${result.previous ?? 'sin definir'}.`,
        ...result,
      })
    }

    if (action === 'resume') {
      const budget = evaluateBudget(account.limits, await control.monthlyUsage().catch(() => null))
      const blocked = launchBlockReason(account.limits, budget)
      if (blocked) return NextResponse.json({ error: blocked }, { status: 409 })
      if (body?.confirm !== true) {
        const [volume, schedules, usdPerPost] = await Promise.all([
          control.taskVolume(),
          control.listTaskSchedules(),
          supabaseAdmin ? loadUsdPerPost(supabaseAdmin) : FALLBACK_USD_PER_POST,
        ])
        const warning = budgetWarning({ mode: 'schedule', volume, usdPerPost, budget, intervalMinutes: intervalMinutesFromCron(schedules[0]?.cron) })
        if (warning) return NextResponse.json({ error: warning, code: 'budget_warning' }, { status: 409 })
      }
    }
    const result = await control.setEnabled(action === 'resume')
    console.info('[apify-control]', { action, account: account.label, ...result })
    const done = action === 'resume' ? 'Extracción programada reactivada.' : 'Extracción programada en pausa.'
    return NextResponse.json({
      success: true,
      message: result.changed.length > 0 ? done : 'Sin cambios: ya estaba en ese estado.',
      ...result,
    })
  } catch (error) {
    console.error('Error en el control de Apify:', error instanceof Error ? error.message : error)
    return error instanceof ControlError
      ? NextResponse.json({ error: error.message }, { status: error.status })
      : NextResponse.json({ error: 'No se pudo completar la operación en Apify' }, { status: 502 })
  }
}
