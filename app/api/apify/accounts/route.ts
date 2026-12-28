import { randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { createAccountStore } from '@/lib/apify-sync/accounts'
import { createAccountService, toControlError } from '@/lib/apify-sync/account-service'
import { loadUsdPerPost } from '@/lib/apify-sync/adapters'

// Administración de cuentas de Apify (solo operador). Las credenciales entran
// por aquí y nunca vuelven a salir: ni en respuestas ni en registros.
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function service(req: Request) {
  if (!supabaseAdmin) return null
  const admin = supabaseAdmin
  const store = createAccountStore(admin)
  // El webhook debe apuntar al dominio estable, no al de un despliegue.
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL
  const baseUrl = production ? `https://${production}` : new URL(req.url).origin
  return { store, usdPerPost: () => loadUsdPerPost(admin), accounts: createAccountService({ store, env: process.env, baseUrl, newSecret: () => randomBytes(32).toString('hex') }) }
}

function failure(err: unknown) {
  const e = toControlError(err)
  if (e !== err) console.error('[apify-cuentas]', err instanceof Error ? err.message : err)
  return NextResponse.json({ error: e.message, ...(e.code ? { code: e.code } : {}) }, { status: e.status })
}

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  const s = service(req)
  if (!s) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })
  try {
    const [accounts, history] = await Promise.all([s.accounts.list(), s.store.history()])
    return NextResponse.json({
      accounts,
      history: history.map((h) => ({ ...h, cost_usd: Number(h.cost_usd) })),
      writable: process.env.VERCEL_ENV !== 'preview',
    })
  } catch (err) {
    return failure(err)
  }
}

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  // Las vistas previas comparten base de datos y cuentas con producción.
  if (process.env.VERCEL_ENV === 'preview') {
    return NextResponse.json({ error: 'La administración de cuentas está deshabilitada en las vistas previas.' }, { status: 409 })
  }
  const s = service(req)
  if (!s) return NextResponse.json({ error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }, { status: 500 })

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const action = body?.action
  const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null
  if (!body || (action !== 'create' && !id)) return NextResponse.json({ error: 'Solicitud no válida' }, { status: 400 })

  try {
    let result: { message: string; ok?: boolean; id?: string; nextRunAt?: string | null }
    switch (action) {
      case 'create': {
        const { id: created, problems, created: parts } = await s.accounts.create(body, auth.email)
        result =
          problems.length === 0
            ? { id: created, message: parts.length > 0 ? `Cuenta conectada. Se preparó: ${parts.join(', ')}.` : 'Cuenta conectada: ya tenía todo lo necesario.' }
            : { id: created, ok: false, message: `La cuenta se guardó, pero falta completar su preparación: ${problems.join(' ')}` }
        break
      }
      case 'update':
        await s.accounts.update(id as string, body)
        result = { message: 'Cambios guardados.' }
        break
      case 'check':
      case 'prepare': {
        const r = await s.accounts[action](id as string)
        result = { ok: r.ok, message: r.ok ? 'Conexión correcta: token, Task, webhook y Schedule.' : r.problems.join(' ') }
        break
      }
      case 'activate':
        result = await s.accounts.activate(id as string)
        break
      case 'activate_resume':
        result = await s.accounts.activateAndResume(id as string, { usdPerPost: await s.usdPerPost(), confirm: body.confirm === true })
        break
      case 'pause':
        result = await s.accounts.pause(id as string)
        break
      case 'delete':
        result = await s.accounts.remove(id as string)
        break
      default:
        return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
    }
    console.info('[apify-cuentas]', { action, id, by: auth.email })
    return NextResponse.json({ success: true, ok: true, ...result })
  } catch (err) {
    return failure(err)
  }
}
