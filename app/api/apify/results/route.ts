import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { loadResults } from '@/lib/apify-sync/results'
import { controlFailure, createControlCenter } from '@/lib/apify-sync/server'

// Resultados por día: plan, corridas, costo por propiedad útil, frescura y repetidas. Solo lee.
export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  const days = Math.min(30, Math.max(1, Number(new URL(req.url).searchParams.get('days')) || 7))
  try {
    const project = await createControlCenter(supabaseAdmin).store.project()
    return NextResponse.json(await loadResults(supabaseAdmin, days, project?.config.timezone ?? 'America/Tijuana'))
  } catch (err) {
    return controlFailure('resultados', err)
  }
}
