import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { controlFailure, createControlCenter, isPreview } from '@/lib/apify-sync/server'

// Grupos de Facebook del proyecto (solo operador). Viven en Supabase; cada
// cambio se lleva a la Task de la cuenta activa.
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  const { store, accounts } = createControlCenter(supabaseAdmin, new URL(req.url).origin)
  try {
    // En una vista previa no se inicializa nada: comparte la base con producción.
    if (isPreview() && !(await store.project())) return NextResponse.json({ groups: [], defaultLimit: null, usdPerPost: 0, intervalMinutes: null, writable: false })
    return NextResponse.json({ ...(await accounts.listGroups()), writable: !isPreview() })
  } catch (err) {
    return controlFailure('apify-grupos', err)
  }
}

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (isPreview()) return NextResponse.json({ error: 'Los grupos no se pueden modificar en las vistas previas.' }, { status: 409 })
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  const { accounts } = createControlCenter(supabaseAdmin, new URL(req.url).origin)
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return NextResponse.json({ error: 'Solicitud no válida' }, { status: 400 })
  const confirm = body.confirm === true
  try {
    const run = {
      add: () => accounts.addGroup(body, auth.email),
      update: () => accounts.updateGroup(body.key, body),
      pause: () => accounts.setGroupStatus(body.key, 'paused', true),
      resume: () => accounts.setGroupStatus(body.key, 'active', confirm),
      delete: () => accounts.removeGroup(body.key),
    }[String(body.action)]
    if (!run) return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
    const result = await run()
    console.info('[apify-grupos]', { action: body.action, key: body.key ?? null, by: auth.email })
    return NextResponse.json({ success: true, ...result })
  } catch (err) {
    return controlFailure('apify-grupos', err)
  }
}
