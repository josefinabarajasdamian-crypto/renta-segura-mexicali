import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'
import { supabaseAdmin } from '@/lib/supabase-admin'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// Dispara la Task de Apify ya configurada (grupo de Facebook, número de
// posts, etc. quedan definidos ahí mismo en el panel de Apify). El webhook
// que ya está configurado en Apify avisa solo cuando la corrida termina, así
// que aquí solo hace falta arrancarla.
//
// Si se manda "from"/"to" (YYYY-MM-DD), se le pide a Apify solo lo posterior
// a "from" (onlyPostsNewerThan, el único límite que el actor soporta de
// forma nativa) y se guarda el rango en import_requests para que el webhook
// recorte también el límite superior al procesar los resultados.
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
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }
  if (!isAdminEmail(user.email)) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 403 })
  }

  const apifyToken = process.env.APIFY_TOKEN
  const taskId = process.env.APIFY_TASK_ID
  if (!apifyToken || !taskId) {
    return NextResponse.json(
      {
        error:
          'Falta configurar APIFY_TOKEN y/o APIFY_TASK_ID en las variables de entorno de Vercel.',
      },
      { status: 500 },
    )
  }

  let body: { from?: string; to?: string } = {}
  try {
    body = await req.json()
  } catch {
    // Sin body también es válido: corre con la configuración por default de la Task.
  }

  const from = body.from && DATE_RE.test(body.from) ? body.from : undefined
  const to = body.to && DATE_RE.test(body.to) ? body.to : undefined

  const runInput = from ? { onlyPostsNewerThan: from, resultsLimit: 100 } : null

  const res = await fetch(
    `https://api.apify.com/v2/actor-tasks/${encodeURIComponent(taskId)}/runs`,
    runInput
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apifyToken}` },
          body: JSON.stringify(runInput),
        }
      : { method: 'POST', headers: { Authorization: `Bearer ${apifyToken}` } },
  )

  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    return NextResponse.json(
      { error: `Apify rechazó la solicitud (HTTP ${res.status}): ${detail.slice(0, 300)}` },
      { status: 502 },
    )
  }

  const data = await res.json()
  const runId = data?.data?.id as string | undefined

  // Se registra la extracción manual ligada a SU corrida (apify_run_id):
  // el webhook la busca por id para aplicar el recorte "Hasta" y etiquetar
  // el lote. Antes se usaba "la más reciente de las últimas 2 h", lo que
  // con corridas programadas recortaba/etiquetaba corridas ajenas.
  if (supabaseAdmin && runId) {
    const { error } = await supabaseAdmin
      .from('import_requests')
      .insert({ from_date: from ?? null, to_date: to ?? null, apify_run_id: runId })
    if (error) console.error('No se pudo registrar la extracción:', error.message)
  }

  return NextResponse.json({
    success: true,
    message: 'Extracción iniciada. Puede tardar uno o dos minutos en terminar.',
    runId,
  })
}
