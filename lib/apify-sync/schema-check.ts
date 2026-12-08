// Verificación REAL del esquema que necesita la extracción incremental.
//
// Por qué existe: el diagnóstico anterior usaba `select(..., { head: true })`.
// Una petición HEAD a una tabla inexistente recibe 404 SIN cuerpo y
// postgrest-js (ver `res.status === 404 && body === ""`) la convierte en un
// 204 sin error, así que el diagnóstico marcaba verde una tabla que no
// existía. Aquí solo se usan peticiones GET (cuerpo JSON con `code`) y se
// clasifica cada falla: conectividad, autenticación, permisos o esquema.
// Nunca se devuelven credenciales ni datos de filas.

export const SYNC_MIGRATION = {
  id: '20261128000000_apify_incremental_sync',
  file: 'supabase/migrations/20261128000000_apify_incremental_sync.sql',
} as const

export const REQUIRED_TABLES = ['apify_sync_runs', 'fb_group_checkpoints', 'fb_scraped_posts', 'apify_sync_locks'] as const

// Columnas que la migración agrega a tablas que ya existían.
export const REQUIRED_COLUMNS: Array<{ table: string; columns: string[] }> = [
  { table: 'import_requests', columns: ['apify_run_id', 'kind', 'status', 'group_key', 'requested_input', 'completed_at'] },
  { table: 'properties', columns: ['source_post_key'] },
  { table: 'demands', columns: ['source_post_key'] },
]

export type ProbeKind =
  | 'ok'
  | 'missing_table'
  | 'missing_column'
  | 'missing_function'
  | 'permission_denied'
  | 'auth'
  | 'connectivity'
  | 'unknown'

export interface PostgrestLikeError {
  code?: string | null
  message?: string | null
  status?: number
}

/** Clasifica un error de PostgREST/Postgres/red en una categoría accionable. */
export function classifyPostgrestError(err: PostgrestLikeError | null | undefined): ProbeKind {
  if (!err) return 'ok'
  const code = (err.code ?? '').toUpperCase()
  const msg = err.message ?? ''
  if (code === 'PGRST205' || code === '42P01') return 'missing_table'
  if (code === 'PGRST204' || code === '42703') return 'missing_column'
  if (code === 'PGRST202' || code === '42883') return 'missing_function'
  if (code === '42501') return 'permission_denied'
  if (code.startsWith('PGRST3') || err.status === 401 || /jwt|invalid api key|apikey/i.test(msg)) return 'auth'
  if (!code && /fetch failed|failed to fetch|network|econn|enotfound|etimedout|socket|timeout|aborted/i.test(msg)) return 'connectivity'
  return 'unknown'
}

function safeDetail(err: PostgrestLikeError | null | undefined): string | undefined {
  if (!err?.message) return undefined
  return err.message.slice(0, 200)
}

export interface ProbeResult {
  kind: ProbeKind
  code?: string
  detail?: string
}

// Interfaz mínima del cliente de Supabase que necesitamos (facilita probar).
interface AdminLike {
  from(table: string): {
    select(columns: string, opts?: { count?: 'exact' }): {
      limit(n: number): PromiseLike<{ error: PostgrestLikeError | null }>
    }
  }
  rpc(fn: string): PromiseLike<{ data: unknown; error: PostgrestLikeError | null }>
}

// Por defecto se sondea con '*': NO todas las tablas tienen columna `id`
// (fb_group_checkpoints usa group_key y apify_sync_locks usa name). Sondear
// `id` provocó un falso negativo (RS-004.1: 42703 "column apify_sync_locks.id
// does not exist") sobre un esquema correcto.
async function probeTable(admin: AdminLike, table: string, columns = '*'): Promise<ProbeResult> {
  try {
    // GET (no HEAD) con limit(0): valida existencia, columnas y permisos sin leer filas.
    const { error } = await admin.from(table).select(columns, { count: 'exact' }).limit(0)
    if (!error) return { kind: 'ok' }
    return { kind: classifyPostgrestError(error), code: error.code ?? undefined, detail: safeDetail(error) }
  } catch (err) {
    return { kind: 'connectivity', detail: err instanceof Error ? err.message.slice(0, 200) : 'error de red' }
  }
}

// ---------------------------------------------------------------------------
// Resultado de public.apify_sync_schema_status() (función de solo lectura que
// agrega la propia migración): existencia, RLS, índices y permisos.
// ---------------------------------------------------------------------------
export interface SchemaStatusPayload {
  migration?: string
  tables?: Record<string, { exists: boolean; rls: boolean }>
  functions?: Record<string, { exists: boolean; service_role: boolean; client_roles: boolean }>
  indexes?: Record<string, boolean>
}

export function evaluateStatusPayload(payload: SchemaStatusPayload | null | undefined): {
  missing: string[]
  insecure: string[]
} {
  const missing: string[] = []
  const insecure: string[] = []
  if (!payload) return { missing: ['apify_sync_schema_status() sin datos'], insecure }
  for (const [t, s] of Object.entries(payload.tables ?? {})) {
    if (!s.exists) missing.push(`tabla ${t}`)
    else if (!s.rls) insecure.push(`tabla ${t} sin RLS`)
  }
  for (const [f, s] of Object.entries(payload.functions ?? {})) {
    if (!s.exists) missing.push(`función ${f}`)
    else {
      if (!s.service_role) insecure.push(`función ${f} no ejecutable por service_role`)
      if (s.client_roles) insecure.push(`función ${f} ejecutable por anon/authenticated`)
    }
  }
  for (const [i, ok] of Object.entries(payload.indexes ?? {})) if (!ok) missing.push(`índice ${i}`)
  return { missing, insecure }
}

export type SchemaOverall = 'ok' | 'connectivity' | 'auth' | 'permissions' | 'schema_incomplete' | 'unknown_error'

export interface SchemaReport {
  ok: boolean
  status: SchemaOverall
  migration: string
  pendingMigrations: string[]
  tables: Record<string, ProbeResult>
  columns: Record<string, ProbeResult>
  rpcStatus: ProbeResult | null
  problems: string[]
  instructions: string[]
}

const RELOAD_HINT =
  "Si la migración YA se ejecutó (to_regclass devuelve el nombre), recarga la caché de PostgREST: ejecuta `notify pgrst, 'reload schema';` en el SQL Editor (o Project Settings → API → Reload schema)."

export async function checkSyncSchema(admin: AdminLike): Promise<SchemaReport> {
  const tables: Record<string, ProbeResult> = {}
  const columns: Record<string, ProbeResult> = {}
  const [tableResults, columnResults] = await Promise.all([
    Promise.all(REQUIRED_TABLES.map(async (t) => [t, await probeTable(admin, t)] as const)),
    Promise.all(REQUIRED_COLUMNS.map(async (c) => [c.table, await probeTable(admin, c.table, c.columns.join(','))] as const)),
  ])
  for (const [t, r] of tableResults) tables[t] = r
  for (const [t, r] of columnResults) columns[t] = r

  const all = [...Object.values(tables), ...Object.values(columns)]
  const problems: string[] = []
  const instructions: string[] = []
  let status: SchemaOverall = 'ok'

  const has = (k: ProbeKind) => all.some((r) => r.kind === k)
  if (has('connectivity')) {
    status = 'connectivity'
    problems.push('No hay respuesta de Supabase desde el servidor (red, proyecto pausado o URL incorrecta).')
    instructions.push('Revisa NEXT_PUBLIC_SUPABASE_URL y que el proyecto de Supabase esté activo (no pausado).')
  } else if (has('auth')) {
    status = 'auth'
    problems.push('Supabase rechazó las credenciales del servidor (JWT inválido o expirado).')
    instructions.push('Revisa SUPABASE_SERVICE_ROLE_KEY: debe ser la service_role del MISMO proyecto que NEXT_PUBLIC_SUPABASE_URL.')
  } else if (has('permission_denied')) {
    status = 'permissions'
    for (const [name, r] of [...Object.entries(tables), ...Object.entries(columns)]) {
      if (r.kind === 'permission_denied') problems.push(`Permiso denegado sobre ${name} para service_role.`)
    }
    instructions.push('Otorga acceso a service_role: `grant all on all tables in schema public to service_role;`')
  } else if (has('missing_table') || has('missing_column')) {
    status = 'schema_incomplete'
    for (const [name, r] of Object.entries(tables)) {
      if (r.kind === 'missing_table') problems.push(`Falta la tabla public.${name}.`)
      else if (r.kind === 'missing_column') problems.push(`public.${name} existe pero le faltan columnas esperadas (${r.detail ?? 'sin detalle'}).`)
    }
    for (const [name, r] of Object.entries(columns)) {
      if (r.kind === 'missing_column' || r.kind === 'missing_table') problems.push(`Faltan columnas de la migración en public.${name}.`)
    }
    instructions.push(
      `Migración pendiente: ${SYNC_MIGRATION.id}. Pasos: 1) ejecuta supabase/manual/backup_apify_sync.sql; 2) ejecuta ${SYNC_MIGRATION.file} en el SQL Editor; 3) vuelve a correr este diagnóstico.`,
      "Para saber si realmente falta, ejecuta: `select to_regclass('public.apify_sync_runs');` (NULL = falta aplicar; con nombre = solo caché desactualizada).",
      RELOAD_HINT,
    )
  } else if (has('unknown')) {
    status = 'unknown_error'
    for (const [name, r] of [...Object.entries(tables), ...Object.entries(columns)]) {
      if (r.kind === 'unknown') problems.push(`Error inesperado al consultar public.${name} (código ${r.code ?? 'n/d'}): ${r.detail ?? 'sin detalle'}.`)
    }
    instructions.push('Revisa los registros de Supabase (Logs → Postgres/API) con el código indicado.')
  }

  // Verificación profunda (funciones, RLS, índices, permisos) solo si las
  // tablas ya responden; si no, sería ruido sobre una migración ausente.
  let rpcStatus: ProbeResult | null = null
  if (status === 'ok') {
    try {
      const { data, error } = await admin.rpc('apify_sync_schema_status')
      if (error) {
        rpcStatus = { kind: classifyPostgrestError(error), code: error.code ?? undefined, detail: safeDetail(error) }
        if (rpcStatus.kind === 'missing_function' || rpcStatus.kind === 'missing_table') {
          status = 'schema_incomplete'
          problems.push('Las tablas existen pero falta apify_sync_schema_status(): la migración quedó incompleta o la caché de PostgREST está desactualizada.')
          instructions.push(`Vuelve a ejecutar ${SYNC_MIGRATION.file} (es idempotente).`, RELOAD_HINT)
        } else if (rpcStatus.kind === 'permission_denied') {
          status = 'permissions'
          problems.push('service_role no puede ejecutar apify_sync_schema_status().')
          instructions.push('Vuelve a ejecutar la sección "Seguridad: RLS + permisos" de la migración.')
        } else {
          status = rpcStatus.kind === 'auth' ? 'auth' : rpcStatus.kind === 'connectivity' ? 'connectivity' : 'schema_incomplete'
          problems.push(`No se pudo verificar el esquema (${rpcStatus.kind}).`)
        }
      } else {
        rpcStatus = { kind: 'ok' }
        const { missing, insecure } = evaluateStatusPayload(data as SchemaStatusPayload)
        if (missing.length > 0) {
          status = 'schema_incomplete'
          problems.push(...missing.map((m) => `Falta ${m}.`))
          instructions.push(`Vuelve a ejecutar ${SYNC_MIGRATION.file} (es idempotente).`, RELOAD_HINT)
        }
        if (insecure.length > 0) {
          if (status === 'ok') status = 'permissions'
          problems.push(...insecure.map((m) => `Permisos: ${m}.`))
          instructions.push('Vuelve a ejecutar la sección "Seguridad: RLS + permisos" de la migración.')
        }
      }
    } catch (err) {
      status = 'connectivity'
      problems.push(`Falló la verificación profunda: ${err instanceof Error ? err.message.slice(0, 200) : 'error de red'}`)
    }
  }

  // Invariante: nunca devolver un estado no-ok sin explicación (RS-004.1: el
  // panel mostraba "falló" sin detalle).
  if (status !== 'ok' && problems.length === 0) problems.push(`Esquema no verificado (estado: ${status}).`)

  return {
    ok: status === 'ok',
    status,
    migration: SYNC_MIGRATION.id,
    pendingMigrations: status === 'schema_incomplete' ? [SYNC_MIGRATION.id] : [],
    tables,
    columns,
    rpcStatus,
    problems,
    instructions,
  }
}
