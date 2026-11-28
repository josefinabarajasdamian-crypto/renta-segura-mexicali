import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'
import { supabaseAdmin } from '@/lib/supabase-admin'

// Supervisión de la extracción incremental (solo operador). Nunca devuelve
// fb_scraped_posts.raw (datos personales): solo conteos y metadatos.
export const dynamic = 'force-dynamic'

const QUEUE_STATUSES = ['pending', 'processing', 'error', 'needs_manual_review'] as const

export async function GET() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey || !supabaseAdmin) {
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
  if (!user) return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  if (!isAdminEmail(user.email)) return NextResponse.json({ error: 'No autorizado' }, { status: 403 })

  const admin = supabaseAdmin
  const [runs, checkpoints, ...queueCounts] = await Promise.all([
    admin
      .from('apify_sync_runs')
      .select(
        'id, apify_run_id, apify_status, status, started_at, finished_at, duration_ms, webhook_deliveries, groups_processed, posts_extracted, posts_new, posts_duplicate, posts_updated, posts_discarded, posts_saved, posts_failed, gemini_requests, backlog_pending, checkpoint_advanced, processing_skipped_reason, error_messages',
      )
      .order('started_at', { ascending: false })
      .limit(30),
    admin
      .from('fb_group_checkpoints')
      .select('group_key, group_url, group_title, last_success_at, newest_post_at, status, consecutive_errors, last_error')
      .order('group_title', { ascending: true }),
    ...QUEUE_STATUSES.map((status) =>
      admin.from('fb_scraped_posts').select('id', { count: 'exact', head: true }).eq('status', status),
    ),
  ])

  const firstError = [runs, checkpoints, ...queueCounts].find((r) => r.error)?.error
  if (firstError) {
    // Probablemente falta ejecutar la migración.
    return NextResponse.json(
      { error: `No se pudo leer el estado de la extracción: ${firstError.message}` },
      { status: 500 },
    )
  }

  const queue = Object.fromEntries(QUEUE_STATUSES.map((s, i) => [s, queueCounts[i].count ?? 0]))
  return NextResponse.json({ runs: runs.data ?? [], checkpoints: checkpoints.data ?? [], queue })
}
