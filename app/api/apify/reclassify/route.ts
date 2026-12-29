import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAdmin } from '@/lib/admin-auth'
import { removeStoredImages } from '@/lib/apify-processing'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { controlFailure, isPreview } from '@/lib/apify-sync/server'
import { CLASSIFIER_VERSION, readPost } from '@/lib/apify-sync/post-content'
import { planRecovery, RECLASSIFY_BATCH, type StoredPost } from '@/lib/apify-sync/reclassify'
import { PUBLIC_LISTING_DAYS } from '@/lib/listing-expiry'

// Publicaciones ya pagadas que se descartaron o quedaron en duda. Nada de esto llama a
// Apify ni publica: lo recuperado vuelve a la cola y termina como borrador por revisar.
export const dynamic = 'force-dynamic'
const PAGE = 200
const TRAY_LIMIT = 50
const UUID = /^[0-9a-f-]{36}$/i

async function candidates(admin: SupabaseClient) {
  const posts: StoredPost[] = []
  for (let from = 0; from < 5000; from += PAGE) {
    const { data, error } = await admin
      .from('fb_scraped_posts')
      .select('id, status, group_key, posted_at, raw, decision')
      .in('status', ['ignored', 'error'])
      .is('raw_purged_at', null)
      // Un anuncio más viejo ya no se mostraría en el directorio.
      .gte('posted_at', new Date(Date.now() - PUBLIC_LISTING_DAYS * 86_400_000).toISOString())
      .or(`decision.is.null,decision->version.lt.${CLASSIFIER_VERSION}`)
      .order('id')
      .range(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    posts.push(...((data ?? []) as unknown as StoredPost[]))
    if (!data || data.length < PAGE) break
  }
  return planRecovery(posts)
}

export async function GET() {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json({ error: 'Supabase no está configurado.' }, { status: 500 })
  try {
    const [recoverable, tray, count] = await Promise.all([
      candidates(supabaseAdmin),
      supabaseAdmin
        .from('fb_scraped_posts')
        .select('id, status, posted_at, raw, decision, rescued_images, last_error')
        .in('status', ['needs_manual_review', 'error'])
        .or('decision.is.null,decision->>reason.neq.ya_publicada')
        .order('first_seen_at', { ascending: false })
        .limit(TRAY_LIMIT),
      supabaseAdmin.from('fb_scraped_posts').select('id', { count: 'exact' }).in('status', ['needs_manual_review', 'error']).or('decision.is.null,decision->>reason.neq.ya_publicada').limit(0),
    ])
    if (tray.error) throw new Error(tray.error.message)
    const rows = (tray.data ?? []) as unknown as Array<StoredPost & { rescued_images: string[] | null; last_error: string | null }>
    return NextResponse.json({
      recoverable: { total: recoverable.length, likely: recoverable.filter((c) => c.chance === 'alta').length, batch: RECLASSIFY_BATCH },
      total: count.count ?? rows.length,
      tray: rows.map((r) => {
        const c = readPost(r.raw)
        return {
          id: r.id,
          reason: r.status === 'error' ? 'error' : (r.decision?.reason ?? 'descarte_dudoso'),
          detail: r.status === 'error' ? r.last_error : (r.decision?.detail ?? null),
          title: c.listing ? `${c.listing.bedrooms} recámara(s), ${c.listing.bathrooms} baño(s)` : c.title || null,
          text: c.body.slice(0, 280),
          price: c.price?.currency === 'MXN' ? c.price.amount : null,
          image: r.rescued_images?.[0] ?? null,
          url: r.raw.url ?? null,
          posted_at: r.posted_at,
        }
      }),
    })
  } catch (err) {
    return controlFailure('descartes', err)
  }
}

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json({ error: 'Supabase no está configurado.' }, { status: 500 })
  if (isPreview()) return NextResponse.json({ error: 'Las vistas previas comparten datos con producción: solo leen.' }, { status: 409 })
  const body = (await req.json().catch(() => null)) as { action?: unknown; id?: unknown } | null
  const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null
  const admin = supabaseAdmin
  try {
    if (body?.action === 'recuperar_historial') {
      const ids = (await candidates(admin)).slice(0, RECLASSIFY_BATCH).map((c) => c.id)
      const { data, error } = ids.length > 0 ? await admin.rpc('requeue_fb_scraped_posts', { p_ids: ids }) : { data: 0, error: null }
      if (error) throw new Error(error.message)
      return NextResponse.json({ queued: Number(data) })
    }
    if (!id) return NextResponse.json({ error: 'Falta la publicación' }, { status: 400 })
    if (body?.action === 'recuperar') {
      const { data, error } = await admin.rpc('requeue_fb_scraped_posts', { p_ids: [id], p_forced: true })
      if (error) throw new Error(error.message)
      return data ? NextResponse.json({ queued: 1 }) : NextResponse.json({ error: 'Ya se había resuelto' }, { status: 409 })
    }
    if (body?.action !== 'descartar' && body?.action !== 'reactivar') return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
    if (body.action === 'reactivar') {
      const { data: post } = await admin.from('fb_scraped_posts').select('decision').eq('id', id).eq('status', 'needs_manual_review').maybeSingle()
      const decision = post?.decision as StoredPost['decision'] | undefined
      if (decision?.reason !== 'republicada' || !decision.property_id) return NextResponse.json({ error: 'No hay un anuncio anterior que reactivar' }, { status: 409 })
      const { data, error } = await admin.from('properties').update({ renewed_at: new Date().toISOString(), status: 'Disponible' }).eq('id', decision.property_id).select('id')
      if (error) throw new Error(error.message)
      if (!data?.length) return NextResponse.json({ error: 'El anuncio anterior ya no existe' }, { status: 409 })
    }
    const { data: images, error } = await admin.rpc('resolve_fb_scraped_post', { p_id: id, p_result: body.action === 'descartar' ? 'ignored' : 'duplicate' })
    if (error) throw new Error(error.message)
    if (images === null) return NextResponse.json({ error: 'Ya se había resuelto' }, { status: 409 })
    await removeStoredImages(admin, images as string[]).catch(() => undefined)
    return NextResponse.json({ ok: true })
  } catch (err) {
    return controlFailure('descartes', err)
  }
}
