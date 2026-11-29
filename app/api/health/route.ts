import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'
import { isAdminEmail } from '@/lib/admin'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { checkSyncSchema, type SchemaReport } from '@/lib/apify-sync/schema-check'

// Diagnóstico de conectividad desde el SERVIDOR (solo operador). Junto con
// la prueba que hace el navegador en el panel, permite ubicar en qué tramo
// ocurre un "TypeError: Failed to fetch": navegador→Vercel, Vercel→Supabase,
// Vercel→Apify. Nunca devuelve valores de variables, solo si existen.
export const dynamic = 'force-dynamic'

async function timed<T>(fn: () => Promise<T>): Promise<{ ok: boolean; ms: number; detail?: string }> {
  const t0 = Date.now()
  try {
    await fn()
    return { ok: true, ms: Date.now() - t0 }
  } catch (err) {
    return { ok: false, ms: Date.now() - t0, detail: err instanceof Error ? err.message.slice(0, 200) : 'error' }
  }
}

export async function GET() {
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

  const env = Object.fromEntries(
    [
      'NEXT_PUBLIC_SUPABASE_URL',
      'NEXT_PUBLIC_SUPABASE_ANON_KEY',
      'SUPABASE_SERVICE_ROLE_KEY',
      'NEXT_PUBLIC_ADMIN_EMAILS',
      'GEMINI_API_KEY',
      'APIFY_TOKEN',
      'APIFY_TASK_ID',
      'APIFY_WEBHOOK_SECRET',
    ].map((k) => [k, Boolean(process.env[k])]),
  )

  // GET con limit(0), nunca HEAD: una petición HEAD a una tabla inexistente
  // devuelve 404 sin cuerpo y postgrest-js la trata como éxito (falso positivo).
  const [supabaseRest, supabaseAdminCheck, schema, apify] = await Promise.all([
    timed(async () => {
      const { error } = await supabase.from('properties').select('id', { count: 'exact' }).limit(0)
      if (error) throw new Error(error.message)
    }),
    timed(async () => {
      if (!supabaseAdmin) throw new Error('SUPABASE_SERVICE_ROLE_KEY ausente')
      const { error } = await supabaseAdmin.from('import_requests').select('id', { count: 'exact' }).limit(0)
      if (error) throw new Error(error.message)
    }),
    (async (): Promise<{ ms: number; report: SchemaReport | null; detail?: string }> => {
      const t0 = Date.now()
      if (!supabaseAdmin) return { ms: 0, report: null, detail: 'SUPABASE_SERVICE_ROLE_KEY ausente' }
      const report = await checkSyncSchema(supabaseAdmin)
      return { ms: Date.now() - t0, report }
    })(),
    timed(async () => {
      if (!process.env.APIFY_TOKEN) throw new Error('APIFY_TOKEN ausente')
      const res = await fetch('https://api.apify.com/v2/users/me', {
        headers: { Authorization: `Bearer ${process.env.APIFY_TOKEN}` },
        signal: AbortSignal.timeout(5_000),
        cache: 'no-store',
      })
      if (!res.ok) throw new Error(`Apify HTTP ${res.status}`)
    }),
  ])

  // syncTables mantiene la forma anterior (ok/ms/detail) para el panel, pero
  // ahora es verdadero solo si TODO el esquema requerido está presente.
  const syncTables = {
    ok: schema.report?.ok === true,
    ms: schema.ms,
    detail: schema.report ? (schema.report.ok ? undefined : (schema.report.problems[0] ?? `Esquema no verificado (${schema.report.status})`)) : schema.detail,
  }

  return NextResponse.json({
    vercelEnv: process.env.VERCEL_ENV ?? null,
    region: process.env.VERCEL_REGION ?? null,
    supabaseHost: new URL(supabaseUrl).host,
    env,
    checks: { supabaseRest, supabaseAdmin: supabaseAdminCheck, syncTables, apify },
    schema: schema.report,
  })
}
