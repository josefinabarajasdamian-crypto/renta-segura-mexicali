import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'
import { resolveApifyTaskId } from '@/lib/apify-sync/adapters'
import {
  checkBudget,
  ControlError,
  createApifyControl,
  isIntervalHours,
  isResultsLimit,
  launchBlockReason,
} from '@/lib/apify-sync/control'
import { resolveApifyProfile } from '@/lib/apify-sync/profiles'

// Pausa, reactivación, frecuencia y volumen del Schedule de Apify (solo operador).
// Modifica recursos reales de la cuenta activa, por eso solo responde a una
// acción explícita del panel. Nunca crea ni elimina nada.
export const maxDuration = 30

export async function POST(req: Request) {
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
      setAll() {},
    },
  })
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Sesión expirada', code: 'no_session' }, { status: 401 })
  if (!isAdminEmail(user.email)) return NextResponse.json({ error: 'No autorizado', code: 'not_admin' }, { status: 403 })

  // Las vistas previas comparten la cuenta de Apify con producción.
  if (process.env.VERCEL_ENV === 'preview') {
    return NextResponse.json({ error: 'El control de Apify está deshabilitado en las vistas previas.' }, { status: 409 })
  }

  const body = (await req.json().catch(() => null)) as { action?: unknown; hours?: unknown; limit?: unknown } | null
  const action = body?.action
  if (action !== 'pause' && action !== 'resume' && action !== 'set_interval' && action !== 'set_limit') {
    return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
  }

  const profile = resolveApifyProfile()
  if (!profile.ready) {
    return NextResponse.json(
      { error: `La configuración de Apify no está lista: ${profile.problems.join(', ')}` },
      { status: 409 },
    )
  }

  try {
    const taskId = await resolveApifyTaskId(profile.token, profile.taskId)
    const control = createApifyControl(profile.token, taskId, { timeoutMs: 20_000 })

    if (action === 'set_interval') {
      if (!isIntervalHours(body?.hours)) return NextResponse.json({ error: 'Frecuencia no válida' }, { status: 400 })
      const result = await control.setInterval(body.hours)
      // Los valores anteriores quedan en el log para poder revertir.
      console.info('[apify-control]', { action, profile: profile.id, ...result })
      return NextResponse.json({
        success: true,
        message: `Frecuencia: cada ${body.hours} h, ventana de ${result.current.window}. Antes: ${result.previous.cron} con ventana ${result.previous.window ?? 'sin definir'}.`,
        ...result,
      })
    }

    if (action === 'set_limit') {
      if (!isResultsLimit(body?.limit)) return NextResponse.json({ error: 'Cantidad no válida' }, { status: 400 })
      const result = await control.setResultsLimit(body.limit)
      console.info('[apify-control]', { action, profile: profile.id, ...result })
      return NextResponse.json({
        success: true,
        message: `Máximo por grupo: ${result.current} publicaciones por corrida. Antes: ${result.previous ?? 'sin definir'}.`,
        ...result,
      })
    }

    if (action === 'resume') {
      const blocked = launchBlockReason(process.env, await checkBudget(process.env, control))
      if (blocked) return NextResponse.json({ error: blocked }, { status: 409 })
    }
    const result = await control.setEnabled(action === 'resume')
    console.info('[apify-control]', { action, profile: profile.id, ...result })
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
