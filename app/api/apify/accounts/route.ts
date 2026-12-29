import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/admin-auth'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { controlFailure, createControlCenter, isPreview } from '@/lib/apify-sync/server'

// Administración de cuentas de Apify (solo operador). Las credenciales entran
// por aquí y nunca vuelven a salir: ni en respuestas ni en registros.
export const dynamic = 'force-dynamic'
export const maxDuration = 60

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const NO_ADMIN = { error: 'Falta configurar SUPABASE_SERVICE_ROLE_KEY.' }

interface ClockStatus {
  job: boolean
  net: boolean
  last_tick: string | null
  last_used: string | null
  test: { waiting: boolean; sent: string | null; answered: string | null; http: number | null }
}

export async function GET(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (!supabaseAdmin) return NextResponse.json(NO_ADMIN, { status: 500 })
  const { store, accounts } = createControlCenter(supabaseAdmin, new URL(req.url).origin)
  try {
    // Estado del reloj, para seguir su prueba.
    if (new URL(req.url).searchParams.has('clock')) {
      const { data, error } = await supabaseAdmin.rpc('extraction_clock_status')
      if (error) return NextResponse.json({ error: 'No se pudo consultar el reloj: revisa que esté aplicada 20261229120000.' }, { status: 503 })
      return NextResponse.json(data as ClockStatus)
    }
    // Verificación en seco: solo lee, por eso también funciona en vistas previas.
    if (new URL(req.url).searchParams.has('verify')) return NextResponse.json({ lines: await accounts.verify() })
    const [list, history] = await Promise.all([accounts.list(), store.history()])
    return NextResponse.json({
      accounts: list,
      history: history.map((h) => ({ ...h, cost_usd: Number(h.cost_usd) })),
      writable: !isPreview(),
    })
  } catch (err) {
    return controlFailure('apify-cuentas', err)
  }
}

export async function POST(req: Request) {
  const auth = await requireAdmin()
  if (auth.denied) return auth.denied
  if (isPreview()) return NextResponse.json({ error: 'La administración de cuentas está deshabilitada en las vistas previas.' }, { status: 409 })
  if (!supabaseAdmin) return NextResponse.json(NO_ADMIN, { status: 500 })
  const { accounts } = createControlCenter(supabaseAdmin, new URL(req.url).origin)

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
  const action = body?.action
  const id = typeof body?.id === 'string' && UUID.test(body.id) ? body.id : null
  if (!body || (!['connect', 'maintain', 'restore'].includes(String(action)) && !id)) return NextResponse.json({ error: 'Solicitud no válida' }, { status: 400 })

  try {
    let result: { message: string | null; ok?: boolean; id?: string }
    switch (action) {
      case 'connect': {
        const r = await accounts.connect(body, auth.email)
        result =
          r.problems.length === 0
            ? { id: r.id, message: `Cuenta "${r.label}" conectada.${r.created.length > 0 ? ` Se preparó: ${r.created.join(', ')}.` : ''}` }
            : { id: r.id, ok: false, message: `La cuenta "${r.label}" se guardó, pero falta terminar su preparación: ${r.problems.join(' ')}` }
        break
      }
      case 'maintain':
        result = await accounts.maintain()
        break
      case 'restore':
        result = await accounts.restoreBackup()
        break
      case 'update':
        await accounts.update(id as string, body)
        result = { message: 'Cambios guardados.' }
        break
      case 'check': {
        const r = await accounts.check(id as string)
        result = { ok: r.ok, message: r.ok ? 'Conexión correcta: token, grupos, webhook y horario.' : r.problems.join(' ') }
        break
      }
      case 'activate':
        result = await accounts.activate(id as string)
        break
      case 'activate_resume':
        result = await accounts.activateAndResume(id as string)
        break
      case 'pause':
        result = await accounts.pause(id as string)
        break
      case 'delete':
        result = await accounts.remove(id as string)
        break
      default:
        return NextResponse.json({ error: 'Acción no válida' }, { status: 400 })
    }
    if (action !== 'maintain' || result.message) console.info('[apify-cuentas]', { action, id: id ?? result.id, by: auth.email })
    return NextResponse.json({ success: true, ok: true, ...result })
  } catch (err) {
    return controlFailure('apify-cuentas', err)
  }
}
