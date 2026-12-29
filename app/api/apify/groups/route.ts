import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { draftPlan, localDate } from '@/lib/apify-sync/planner-service'
import { projectCycle } from '@/lib/apify-sync/projection'
import { controlFailure, createControlCenter, isPreview } from '@/lib/apify-sync/server'

// Grupos de Facebook del proyecto (solo operador). Viven en Supabase; cada
// cambio se lleva a la Task de la cuenta activa.
export const dynamic = 'force-dynamic'
export const maxDuration = 60

/** El plan de hoy, o cómo saldría con los datos de ahora. Null si no se puede calcular. */
async function todaysPlan(center: ReturnType<typeof createControlCenter>) {
  try {
    const project = await center.accounts.project()
    const saved = await center.plans.plan(localDate(Date.now(), project.config.timezone).date)
    if (saved) return { status: saved.status, reason: saved.reason, budget: saved.budget, decisions: saved.decisions }
    const account = await center.planner.activeAccount()
    if (!account?.ready) return null
    const draft = await draftPlan(center.planner, project, account, Date.now())
    return 'plan' in draft
      ? { status: 'draft', reason: null, budget: draft.plan.budget, decisions: draft.plan.decisions, projection: projectCycle(draft.input) }
      : { status: 'blocked', reason: draft.blocked, budget: null, decisions: [] }
  } catch {
    return null
  }
}

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  const center = createControlCenter(supabaseAdmin, new URL(req.url).origin)
  const { store, accounts } = center
  try {
    // En una vista previa no se inicializa nada: comparte la base con producción.
    if (isPreview() && !(await store.project())) return NextResponse.json({ groups: [], defaultLimit: null, runHour: null, plan: null, writable: false })
    const [groups, plan] = await Promise.all([accounts.listGroups(), todaysPlan(center)])
    return NextResponse.json({ ...groups, plan, writable: !isPreview() })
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
  try {
    const run = {
      add: () => accounts.addGroup(body, auth.email),
      update: () => accounts.updateGroup(body.key, body),
      pause: () => accounts.setGroupStatus(body.key, 'paused'),
      resume: () => accounts.setGroupStatus(body.key, 'active'),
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
