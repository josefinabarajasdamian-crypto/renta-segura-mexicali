// Llamadas del navegador a /api con errores clasificados.
//
// "TypeError: Failed to fetch" es lo único que el navegador revela cuando una
// petición no obtiene respuesta HTTP utilizable, y mezcla causas distintas
// (red caída, bloqueador, solicitud cancelada al navegar, redirección a otro
// origen sin CORS —p. ej. la pantalla de Vercel Authentication o un login—,
// timeout). Con redirect: 'manual' las redirecciones se ven como
// `opaqueredirect` en vez de convertirse en "Failed to fetch", y el cuerpo y
// el código HTTP permiten distinguir sesión de Vercel, sesión de la app y
// permisos. Nada de esto registra cookies, cabeceras ni cuerpos.

export type ApiFailureKind =
  | 'offline'
  | 'timeout'
  | 'aborted'
  | 'redirect'
  | 'vercel_protection'
  | 'no_session'
  | 'forbidden'
  | 'schema_incomplete'
  | 'server'
  | 'network'
  | 'unknown'

export class ApiError extends Error {
  readonly kind: ApiFailureKind
  readonly status?: number
  /** Código de la app en el cuerpo de la respuesta (p. ej. budget_warning). */
  readonly code?: string
  constructor(kind: ApiFailureKind, message: string, status?: number, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.kind = kind
    this.status = status
    this.code = code
  }
}

const MESSAGES: Record<ApiFailureKind, string> = {
  offline: 'Sin conexión a internet en este dispositivo.',
  timeout: 'La solicitud tardó demasiado y se canceló. Intenta de nuevo.',
  aborted: 'La solicitud se canceló (por ejemplo, al cambiar de página).',
  redirect:
    'El servidor redirigió la solicitud a otra dirección (sesión de Vercel o de la app vencida). Recarga la página e inicia sesión de nuevo.',
  vercel_protection:
    'Vercel Authentication bloqueó la solicitud (despliegue de vista previa protegido). Inicia sesión en Vercel o usa el dominio de producción.',
  no_session: 'Tu sesión de la app expiró. Inicia sesión de nuevo.',
  forbidden: 'Tu cuenta no tiene permiso de operador para esta acción.',
  schema_incomplete: 'La base de datos no tiene la migración de extracción aplicada. Revisa el diagnóstico del panel.',
  server: 'El servidor respondió con un error.',
  network:
    'La solicitud no obtuvo respuesta (red, bloqueador de contenido o servidor inalcanzable).',
  unknown: 'Error inesperado.',
}

export function describeFailure(kind: ApiFailureKind): string {
  return MESSAGES[kind]
}

/** Clasifica una excepción lanzada por fetch(). */
export function classifyThrown(err: unknown, ctx: { online?: boolean; timedOut?: boolean; callerAborted?: boolean }): ApiFailureKind {
  if (ctx.online === false) return 'offline'
  if (ctx.timedOut) return 'timeout'
  const name = err instanceof Error ? err.name : ''
  if (ctx.callerAborted || name === 'AbortError') return 'aborted'
  if (err instanceof TypeError) return 'network'
  return 'unknown'
}

/** Clasifica una respuesta HTTP que no se puede usar. */
export function classifyResponse(res: {
  type?: string
  status: number
  ok: boolean
  contentType: string | null
  body?: { code?: string; error?: string } | null
}): ApiFailureKind | null {
  if (res.type === 'opaqueredirect') return 'redirect'
  const isJson = (res.contentType ?? '').includes('application/json')
  if (!isJson && res.status !== 204) {
    // Respuesta HTML donde se esperaba JSON: la sirvió un intermediario
    // (Vercel Authentication, página de error de la plataforma, etc.).
    return res.status === 401 || res.status === 403 ? 'vercel_protection' : res.ok ? 'unknown' : 'server'
  }
  if (res.ok) return null
  const code = res.body?.code
  if (res.status === 401 || code === 'no_session') return 'no_session'
  if (res.status === 403 || code === 'not_admin') return 'forbidden'
  if (code === 'schema_incomplete') return 'schema_incomplete'
  return 'server'
}

export interface ApiFetchOptions extends Omit<RequestInit, 'redirect'> {
  timeoutMs?: number
}

/** fetch JSON con clasificación de fallos. Lanza ApiError. */
export async function apiFetchJson<T = Record<string, unknown>>(url: string, opts: ApiFetchOptions = {}): Promise<T> {
  const { timeoutMs = 60_000, signal: callerSignal, ...init } = opts
  const online = typeof navigator === 'undefined' ? undefined : navigator.onLine
  if (online === false) throw new ApiError('offline', MESSAGES.offline)

  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, timeoutMs)
  const onCallerAbort = () => ctrl.abort()
  callerSignal?.addEventListener('abort', onCallerAbort)
  const started = Date.now()
  const path = url.split('?')[0]

  try {
    let res: Response
    try {
      res = await fetch(url, { cache: 'no-store', ...init, redirect: 'manual', signal: ctrl.signal })
    } catch (err) {
      const kind = classifyThrown(err, {
        online: typeof navigator === 'undefined' ? undefined : navigator.onLine,
        timedOut,
        callerAborted: callerSignal?.aborted === true,
      })
      console.error('[api]', { path, kind, ms: Date.now() - started })
      throw new ApiError(kind, MESSAGES[kind])
    }

    const contentType = res.headers?.get?.('content-type') ?? null
    let body: { code?: string; error?: string } | null = null
    if ((contentType ?? '').includes('application/json')) body = await res.json().catch(() => null)
    const kind = classifyResponse({ type: res.type, status: res.status, ok: res.ok, contentType, body })
    if (kind) {
      console.error('[api]', { path, kind, status: res.status, ms: Date.now() - started })
      const detail = kind === 'server' || kind === 'schema_incomplete' ? (body?.error ?? MESSAGES[kind]) : MESSAGES[kind]
      throw new ApiError(kind, detail, res.status, body?.code)
    }
    return (body ?? {}) as T
  } finally {
    clearTimeout(timer)
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * POST que puede responder "esto puede superar tu presupuesto": pregunta y, si el
 * operador acepta, repite con confirm: true. Devuelve null si no acepta.
 */
export async function postWithBudgetConfirm<T>(
  url: string,
  body: Record<string, unknown>,
  ask: (warning: string) => boolean,
  timeoutMs = 60_000,
): Promise<T | null> {
  const post = (payload: Record<string, unknown>) =>
    apiFetchJson<T>(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs,
    })
  try {
    return await post(body)
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'budget_warning') throw err
    return ask(`Advertencia de presupuesto\n\n${err.message}\n\n¿Continuar de todos modos?`) ? post({ ...body, confirm: true }) : null
  }
}
