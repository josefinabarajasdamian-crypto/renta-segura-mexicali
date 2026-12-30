import { after, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { isPreview } from '@/lib/apify-sync/server'
import { compareWaiting } from '@/lib/photos/compare'
import { processPhotoQueue } from '@/lib/photos/fingerprints'
import { afterClassification } from '@/lib/publication/service'

// Lo llama el reloj de fotos (fire_photo_tick) solo cuando hay huellas pendientes, con un
// pase de un solo uso. No usa Apify ni Gemini.
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(req: Request) {
  const deadline = Date.now() + 35_000
  if (isPreview() || !supabaseAdmin) return NextResponse.json({ error: 'No disponible' }, { status: 409 })
  const admin = supabaseAdmin
  const body = (await req.json().catch(() => null)) as { token?: unknown } | null
  if (typeof body?.token !== 'string' || body.token.length > 200) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  const { data: purpose, error } = await admin.rpc('consume_extraction_tick', { p_token: body.token })
  if (error) return NextResponse.json({ error: 'No disponible' }, { status: 503 })
  if (purpose !== 'fotos') return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  try {
    const photos = await processPhotoQueue(admin, deadline)
    const checked = await compareWaiting(admin, deadline + 10_000)
    if (photos.done + checked.compared > 0) after(() => afterClassification(admin).catch((err) => console.warn('[publicación] sin recomendaciones:', err?.message)))
    console.info('[huellas]', { ...photos, ...checked })
    return NextResponse.json({ ...photos, ...checked })
  } catch (err) {
    console.error('[huellas]', err instanceof Error ? err.message : (err as { message?: string } | null)?.message)
    return NextResponse.json({ error: 'Se reintentará' }, { status: 500 })
  }
}
