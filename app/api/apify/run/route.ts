import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { checkBudget, createApifyControl, launchBlockReason } from '@/lib/apify-sync/control'
import { resolveApifyProfile } from '@/lib/apify-sync/profiles'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// Dispara la Task de Apify ya configurada (grupo de Facebook, número de
// posts, etc. quedan definidos ahí mismo en el panel de Apify). El webhook
// que ya está configurado en Apify avisa solo cuando la corrida termina, así
// que aquí solo hace falta arrancarla.
//
// Si se manda "from" (YYYY-MM-DD), se le pide a Apify solo lo posterior
// (onlyPostsNewerThan). "to" se guarda como referencia del lote: ya NO se
// descarta nada por fecha — lo extraído ya se pagó en Apify y entra a la
// cola deduplicada.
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
      setAll() {
        // Solo leemos la sesión para verificar quién llama; no hace falta
        // refrescar cookies en esta ruta.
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

  const profile = resolveApifyProfile()
  if (!profile.ready) {
    return NextResponse.json(
      { error: `Falta configurar en las variables de entorno de Vercel: ${profile.problems.join(', ')}.` },
      { status: 500 },
    )
  }
  const { token: apifyToken, taskId } = profile

  // Freno de gasto: pausa de lanzamientos y tope mensual (si está definido).
  const blocked = launchBlockReason(process.env, await checkBudget(process.env, createApifyControl(apifyToken, taskId)))
  if (blocked) return NextResponse.json({ error: blocked, code: 'launch_blocked' }, { status: 409 })

  let body: { from?: string; to?: string } = {}
  try {
    body = await req.json()
  } catch {
    // Sin body también es válido: corre con la configuración por default de la Task.
  }

  const from = body.from && DATE_RE.test(body.from) ? body.from : undefined
  const to = body.to && DATE_RE.test(body.to) ? body.to : undefined

  // Con "Desde", el input es explícito y la solicitud se puede reconocer
  // por él si el webhook llega antes del vínculo. Sin "Desde" corre con el
  // input de la Task y solo se vincula por apify_run_id (paso 2).
  const runInput: Record<string, unknown> = from
    ? { onlyPostsNewerThan: from, resultsLimit: 100, viewOption: 'CHRONOLOGICAL' }
    : {}

  // 1. Registrar la solicitud ANTES de lanzar (status 'launching'). Antes
  // se insertaba después: si el webhook llegaba primero, la corrida se
  // trataba como ajena. Ahora el webhook la reclama por su input exacto.
  let requestId: string | null = null
  if (supabaseAdmin) {
    const { data, error } = await supabaseAdmin
      .from('import_requests')
      .insert({ kind: 'manual', status: 'launching', from_date: from ?? null, to_date: to ?? null, requested_input: runInput })
      .select('id')
      .single()
    if (error) {
      console.error('No se pudo registrar la extracción:', error.message)
      return NextResponse.json({ error: 'No se pudo registrar la extracción' }, { status: 500 })
    }
    requestId = data.id as string
  }

  const res = await fetch(`https://api.apify.com/v2/actor-tasks/${encodeURIComponent(taskId)}/runs`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apifyToken}` },
    body: JSON.stringify(runInput),
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    if (supabaseAdmin && requestId) {
      await supabaseAdmin.from('import_requests').update({ status: 'failed' }).eq('id', requestId)
    }
    return NextResponse.json(
      { error: `Apify rechazó la solicitud (HTTP ${res.status}): ${detail.slice(0, 300)}` },
      { status: 502 },
    )
  }

  const data = await res.json()
  const runId = data?.data?.id as string | undefined

  // 2. Vincular. Si el webhook ya la reclamó, apify_run_id ya no es null y
  // esta actualización no toca nada.
  if (supabaseAdmin && requestId && runId) {
    const { error } = await supabaseAdmin
      .from('import_requests')
      .update({ apify_run_id: runId, status: 'linked' })
      .eq('id', requestId)
      .is('apify_run_id', null)
    if (error && error.code !== '23505') console.error('No se pudo vincular la extracción:', error.message)
  }

  return NextResponse.json({
    success: true,
    message: 'Extracción iniciada. Puede tardar uno o dos minutos en terminar.',
    runId,
  })
}
