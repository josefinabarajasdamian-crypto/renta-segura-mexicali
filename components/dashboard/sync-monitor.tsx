'use client'

import { useCallback, useEffect, useState } from 'react'
import { Activity, ChevronDown, Loader2, RefreshCw, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { supabase } from '@/lib/supabase'
import { ApiError, apiFetchJson, describeFailure } from '@/lib/client-fetch'
import type { SchemaReport } from '@/lib/apify-sync/schema-check'
import { cn } from '@/lib/utils'
import { gapWarningMs, isGapGroup } from '@/lib/sync-gap'
import { ApifyAccounts, type AccountsResponse } from '@/components/dashboard/apify-accounts'
import { ExtractionControls, type ExtractionControlState } from '@/components/dashboard/extraction-controls'

interface DiagLine {
  label: string
  ok: boolean
  detail: string
}

// Ubica en qué tramo falla un "TypeError: Failed to fetch": navegador→
// Vercel (/api/health), navegador→Supabase (directo) y, desde el servidor,
// Vercel→Supabase / Vercel→Apify.
async function runDiagnostics(): Promise<DiagLine[]> {
  const lines: DiagLine[] = []
  const host = typeof window !== 'undefined' ? window.location.host : ''
  lines.push({ label: 'Navegador en línea', ok: navigator.onLine, detail: navigator.onLine ? 'sí' : 'sin conexión' })
  const generated = /\.vercel\.app$/.test(host) && /-git-|-[a-z0-9]{9}-/.test(host)
  lines.push({
    label: 'Dominio',
    ok: !generated,
    detail: generated
      ? `${host}: URL generada protegida por Vercel Authentication; si la sesión de Vercel expira, las llamadas a /api fallan con "Failed to fetch". Usa el dominio de producción.`
      : host,
  })
  const t0 = performance.now()
  try {
    {
      const body = await apiFetchJson<{
        checks?: Record<string, { ok: boolean; ms: number; detail?: string }>
        env?: Record<string, boolean>
        schema?: SchemaReport | null
      }>('/api/health', { timeoutMs: 20_000 })
      const ms = Math.round(performance.now() - t0)
      lines.push({ label: 'Navegador → Vercel (/api)', ok: true, detail: `respuesta correcta en ${ms} ms` })
      const checks = (body?.checks ?? {}) as Record<string, { ok: boolean; ms: number; detail?: string }>
      const names: Record<string, string> = {
        supabaseRest: 'Vercel → Supabase (anon)',
        supabaseAdmin: 'Vercel → Supabase (service role)',
        syncTables: 'Esquema de extracción (migración)',
        apify: 'Vercel → Apify',
      }
      for (const [k, v] of Object.entries(checks)) {
        lines.push({ label: names[k] ?? k, ok: v.ok, detail: v.ok ? `${v.ms} ms` : (v.detail ?? 'falló sin detalle: revisa los problemas del esquema listados abajo') })
      }
      const env = (body?.env ?? {}) as Record<string, boolean>
      const missing = Object.entries(env).filter(([, present]) => !present).map(([k]) => k)
      const schema = body?.schema
      if (schema && !schema.ok) {
        for (const p of schema.problems) lines.push({ label: 'Esquema: problema', ok: false, detail: p })
        for (const i of schema.instructions) lines.push({ label: 'Qué hacer', ok: false, detail: i })
      }
      if (body?.env) lines.push({ label: 'Variables de entorno', ok: missing.length === 0, detail: missing.length ? `faltan: ${missing.join(', ')}` : 'completas' })
    }
  } catch (err) {
    const kind = err instanceof ApiError ? err.kind : 'network'
    lines.push({
      label: 'Navegador → Vercel (/api)',
      ok: false,
      detail: `${kind}: ${err instanceof ApiError ? err.message : describeFailure('network')}`,
    })
  }
  if (supabase) {
    const t1 = performance.now()
    const { error } = await supabase.from('properties').select('id', { count: 'exact' }).limit(0)
    lines.push({
      label: 'Navegador → Supabase (directo)',
      ok: !error,
      detail: error ? `${error.message}${/fetch/i.test(error.message) ? ' — bloqueado o inalcanzable desde este navegador (red, bloqueador, proyecto pausado)' : ''}` : `${Math.round(performance.now() - t1)} ms`,
    })
  } else {
    lines.push({ label: 'Navegador → Supabase (directo)', ok: false, detail: 'cliente sin configurar (NEXT_PUBLIC_SUPABASE_*)' })
  }
  return lines
}

interface SyncRun {
  id: string
  apify_run_id: string
  /** Ausentes hasta aplicar la migración de cuentas. */
  account_id?: string | null
  cost_usd?: number | string | null
  run_kind: 'scheduled' | 'manual' | 'recovery'
  apify_status: string | null
  status: 'running' | 'succeeded' | 'partial' | 'failed' | 'skipped'
  started_at: string
  duration_ms: number | null
  webhook_deliveries: number
  groups_processed: number
  posts_extracted: number
  posts_new: number
  posts_duplicate: number
  posts_updated: number
  posts_discarded: number
  posts_saved: number
  posts_failed: number
  gemini_requests: number
  posts_processed: number
  posts_deferred: number
  truncated_groups: number
  recovery_launched: number
  alerts: string[]
  backlog_pending: number | null
  checkpoint_advanced: boolean
  processing_skipped_reason: string | null
  error_messages: string[]
}

interface Checkpoint {
  group_key: string
  group_url: string | null
  group_title: string | null
  last_success_at: string | null
  newest_post_at: string | null
  covered_until: string | null
  needs_recovery: boolean
  recovery_from: string | null
  recovery_attempts: number
  recovery_blocked: boolean
  status: 'pending' | 'ok' | 'error'
  consecutive_errors: number
  last_error: string | null
}

interface SyncStatus {
  health: 'ok' | 'atencion' | 'critico' | 'sin_datos'
  healthReasons: string[]
  lastSuccessAt: string | null
  lastFailureAt: string | null
  schedule: ExtractionControlState['schedule']
  control: ExtractionControlState['control']
  last24h: {
    runs: number
    extracted: number
    received: number
    processed: number
    duplicatesAvoided: number
    saved: number
    geminiRequests: number
    geminiPerRun: number
    geminiPerMinute: number
  }
  apifyCost: {
    real: {
      spent30dUsd: number
      runs: number
      avgPerRunUsd: number
      basis: 'programadas' | 'todas'
      monthlyUsdAt60min: number
      monthlyUsdAt30min: number
      monthlyUsdAt15min: number
    } | null
    pricePer1000: number
    extracted30d: number
    estimated30dUsd: number
    projectedMonthlyUsdAt15min: number | null
  }
  oldestPendingAt: string | null
  activeRecoveries: number
  runs: SyncRun[]
  checkpoints: Checkpoint[]
  queue: Record<'pending' | 'processing' | 'error' | 'needs_manual_review', number>
}

const HEALTH: Record<SyncStatus['health'], { label: string; className: string }> = {
  ok: { label: 'Operando normal', className: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400' },
  atencion: { label: 'Requiere atención', className: 'bg-amber-500/10 text-amber-700 dark:text-amber-400' },
  critico: { label: 'Crítico', className: 'bg-destructive/10 text-destructive' },
  sin_datos: { label: 'Sin corridas aún', className: 'bg-muted text-muted-foreground' },
}

const KIND_LABEL: Record<SyncRun['run_kind'], string> = {
  scheduled: 'Programada',
  manual: 'Manual',
  recovery: 'Recuperación',
}

function formatAge(iso: string | null) {
  if (!iso) return '—'
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60_000)
  if (min < 60) return `${min} min`
  if (min < 48 * 60) return `${Math.round(min / 60)} h`
  return `${Math.round(min / 1440)} d`
}

function Stat({ label, value, hint, alert }: { label: string; value: string | number; hint?: string; alert?: boolean }) {
  return (
    <div className="rounded-xl border border-border bg-muted/30 px-3 py-2" title={hint}>
      <p className="text-[0.7rem] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className={cn('text-sm font-semibold tabular-nums text-foreground', alert && 'text-destructive')}>{value}</p>
    </div>
  )
}

const STATUS_STYLE: Record<SyncRun['status'], string> = {
  succeeded: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
  partial: 'bg-amber-500/10 text-amber-700 dark:text-amber-400',
  failed: 'bg-destructive/10 text-destructive',
  running: 'bg-primary/10 text-primary',
  skipped: 'bg-muted text-muted-foreground',
}

const STATUS_LABEL: Record<SyncRun['status'], string> = {
  succeeded: 'Completa',
  partial: 'Parcial',
  failed: 'Fallida',
  running: 'En curso',
  skipped: 'Omitida',
}

function formatDate(value: string | null) {
  if (!value) return '—'
  return new Date(value).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })
}

export function SyncMonitor() {
  const [open, setOpen] = useState(false)
  const [data, setData] = useState<SyncStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [diag, setDiag] = useState<DiagLine[] | null>(null)
  const [diagRunning, setDiagRunning] = useState(false)
  const [accountsData, setAccountsData] = useState<AccountsResponse | null>(null)
  const [accountsError, setAccountsError] = useState<string | null>(null)
  const accounts = accountsData?.accounts ?? []
  const [runsAccount, setRunsAccount] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const body = await apiFetchJson<SyncStatus>(`/api/apify/sync-status${runsAccount ? `?account=${runsAccount}` : ''}`, { timeoutMs: 20_000 })
      setData(body)
      setError(null)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo cargar el estado')
    } finally {
      setLoading(false)
    }
  }, [runsAccount])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const loadAccounts = useCallback(async () => {
    try {
      setAccountsData(await apiFetchJson<AccountsResponse>('/api/apify/accounts', { timeoutMs: 30_000 }))
      setAccountsError(null)
    } catch (err) {
      setAccountsError(err instanceof ApiError ? err.message : 'No se pudieron cargar las cuentas')
    }
  }, [])

  useEffect(() => {
    if (open) void loadAccounts()
  }, [open, loadAccounts])

  const refresh = useCallback(async () => {
    await Promise.all([load(), loadAccounts()])
  }, [load, loadAccounts])

  const now = Date.now()
  const gapThreshold = gapWarningMs(data?.runs ?? [], data?.schedule?.enabled ? data.schedule.intervalMinutes : null)
  const gapGroups = (data?.checkpoints ?? []).filter((c) => isGapGroup(c, gapThreshold, now))
  const hasAlert = data ? data.health === 'atencion' || data.health === 'critico' : false

  return (
    <section className="mb-6 rounded-2xl border border-border bg-background">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
        aria-expanded={open}
      >
        <Activity className="size-4 text-primary" />
        <span className="flex-1 text-sm font-semibold text-foreground">Supervisión de extracciones</span>
        {data && hasAlert && <TriangleAlert className="size-4 text-amber-600" />}
        <ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>

      {open && (
        <div className="space-y-4 border-t border-border px-4 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {data ? (
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="rounded-full bg-muted px-2.5 py-1">En cola: {data.queue.pending}</span>
                <span className="rounded-full bg-muted px-2.5 py-1">Procesando: {data.queue.processing}</span>
                <span className="rounded-full bg-muted px-2.5 py-1">Con error: {data.queue.error}</span>
                <span className="rounded-full bg-muted px-2.5 py-1">
                  Revisión manual: {data.queue.needs_manual_review}
                </span>
              </div>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={diagRunning}
                onClick={async () => {
                  setDiagRunning(true)
                  setDiag(await runDiagnostics())
                  setDiagRunning(false)
                }}
              >
                {diagRunning ? <Loader2 className="size-3.5 animate-spin" /> : null}
                Diagnóstico de conexión
              </Button>
              <Button variant="outline" size="sm" className="gap-1.5" onClick={refresh} disabled={loading}>
                {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                Actualizar
              </Button>
            </div>
          </div>

          {diag && (
            <ul className="space-y-1 rounded-xl border border-border p-3 text-xs">
              {diag.map((d) => (
                <li key={d.label} className="flex gap-2">
                  <span className={d.ok ? 'text-emerald-600' : 'text-destructive'}>{d.ok ? '✓' : '✗'}</span>
                  <span className="font-medium text-foreground">{d.label}:</span>
                  <span className="text-muted-foreground">{d.detail}</span>
                </li>
              ))}
            </ul>
          )}

          {error && <p className="text-sm text-destructive">{error}</p>}

          {data && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn('rounded-full px-2.5 py-1 text-xs font-semibold', HEALTH[data.health].className)}>
                  {HEALTH[data.health].label}
                </span>
                {data.healthReasons.map((r) => (
                  <span key={r} className="text-xs text-muted-foreground">
                    · {r}
                  </span>
                ))}
              </div>

              <ApifyAccounts data={accountsData} error={accountsError} onChanged={refresh} />

              <ExtractionControls
                schedule={data.schedule}
                control={data.control}
                onChanged={refresh}
              />

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <Stat label="Última exitosa" value={formatDate(data.lastSuccessAt)} />
                <Stat label="Última fallida" value={formatDate(data.lastFailureAt)} alert={Boolean(data.lastFailureAt)} />
                <Stat
                  label="Próxima prevista"
                  value={
                    data.schedule == null
                      ? 'No disponible'
                      : data.schedule.enabled
                        ? formatDate(data.schedule.nextRunAt)
                        : 'Schedule inactivo'
                  }
                  hint="Según el Schedule de Apify que ejecuta la Task"
                />
                <Stat label="Nuevas (24 h)" value={data.last24h.received} hint="Publicaciones nuevas o modificadas recibidas" />
                <Stat label="Duplicados evitados (24 h)" value={data.last24h.duplicatesAvoided} />
                <Stat label="Pendientes" value={data.queue.pending + data.queue.processing} />
                <Stat label="Con error" value={data.queue.error} alert={data.queue.error > 0} />
                <Stat label="Pendiente más antiguo" value={formatAge(data.oldestPendingAt)} />
                <Stat
                  label="Procesadas / recibidas (24 h)"
                  value={`${data.last24h.processed} / ${data.last24h.received}`}
                  alert={data.last24h.processed < data.last24h.received}
                  hint="Si procesadas < recibidas de forma sostenida, Gemini no da abasto"
                />
                <Stat
                  label="Gemini"
                  value={`${data.last24h.geminiPerRun}/corrida · ${data.last24h.geminiPerMinute}/min`}
                  hint="Capacidad real medida en las últimas 24 h"
                />
                <Stat
                  label={data.apifyCost.real ? 'Apify 30 días (real)' : 'Apify 30 días (estimado)'}
                  value={`$${data.apifyCost.real ? data.apifyCost.real.spent30dUsd : data.apifyCost.estimated30dUsd} USD`}
                  hint={
                    data.apifyCost.real
                      ? `Uso facturable real de ${data.apifyCost.real.runs} corrida(s), según Apify.`
                      : `Apify no respondió: ${data.apifyCost.extracted30d} resultados × $${data.apifyCost.pricePer1000}/1000. Solo cubre resultados, no cómputo: es un mínimo.`
                  }
                />
                <Stat
                  label="Proyección cada 15 min"
                  value={
                    data.apifyCost.real
                      ? `$${data.apifyCost.real.monthlyUsdAt15min}/mes`
                      : data.apifyCost.projectedMonthlyUsdAt15min != null
                        ? `$${data.apifyCost.projectedMonthlyUsdAt15min}/mes`
                        : '—'
                  }
                  hint={
                    data.apifyCost.real
                      ? `$${data.apifyCost.real.avgPerRunUsd}/corrida (${data.apifyCost.real.basis}) × 2,880 corridas/mes. Cada hora: $${data.apifyCost.real.monthlyUsdAt60min}/mes. Orientativo.`
                      : 'Promedio de resultados por corrida × 2,880 corridas/mes (solo resultados, es un mínimo)'
                  }
                />
              </div>

              {gapGroups.length > 0 && (
                <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                  {gapGroups.length} grupo(s) con hueco o sin extracción exitosa reciente
                  {data.activeRecoveries > 0 ? ` · ${data.activeRecoveries} recuperación(es) en curso` : ''}. Si la
                  recuperación automática está desactivada, puedes lanzar una extracción con &quot;Desde&quot;: trae como
                  máximo {data.control.volume?.resultsLimit ?? 9} publicaciones por grupo, las más recientes
                  {data.control.maxRunCostUsd !== null ? `, y cuesta hasta $${data.control.maxRunCostUsd.toFixed(2)}` : ''}. Con un
                  límite bajo este aviso es normal.
                </p>
              )}

              <div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Grupos</h3>
                {data.checkpoints.length === 0 ? (
                  <p className="text-xs text-muted-foreground">Aún no hay corridas registradas.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs">
                      <thead className="text-left text-muted-foreground">
                        <tr>
                          <th className="py-1 pr-3 font-medium">Grupo</th>
                          <th className="py-1 pr-3 font-medium">Último éxito</th>
                          <th className="py-1 pr-3 font-medium" title="Checkpoint efectivo: todo lo publicado hasta aquí ya se extrajo">
                            Cubierto hasta
                          </th>
                          <th className="py-1 pr-3 font-medium">Recuperación</th>
                          <th className="py-1 font-medium">Errores seguidos</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.checkpoints.map((c) => (
                          <tr key={c.group_key} className="border-t border-border">
                            <td className="py-1.5 pr-3">{c.group_title || c.group_key}</td>
                            <td className="py-1.5 pr-3">{formatDate(c.last_success_at)}</td>
                            <td className="py-1.5 pr-3">{formatDate(c.covered_until)}</td>
                            <td className={cn('py-1.5 pr-3', c.recovery_blocked && 'font-semibold text-destructive')}>
                              {c.recovery_blocked
                                ? 'Bloqueada (manual)'
                                : c.needs_recovery
                                  ? `Pendiente desde ${formatDate(c.recovery_from)}${c.recovery_attempts ? ` · ${c.recovery_attempts} intento(s)` : ''}`
                                  : '—'}
                            </td>
                            <td
                              className={cn('py-1.5', c.consecutive_errors > 0 && 'font-semibold text-destructive')}
                              title={c.last_error ?? undefined}
                            >
                              {c.consecutive_errors}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Últimas corridas</h3>
                  {accounts.length > 1 && (
                    <select
                      aria-label="Filtrar corridas por cuenta"
                      className="rounded-lg border border-border bg-background px-2 py-1 text-xs text-foreground"
                      value={runsAccount}
                      onChange={(e) => setRunsAccount(e.target.value)}
                    >
                      <option value="">Todas las cuentas</option>
                      {accounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.label}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="text-left text-muted-foreground">
                      <tr>
                        <th className="py-1 pr-3 font-medium">Inicio</th>
                        <th className="py-1 pr-3 font-medium">Cuenta</th>
                        <th className="py-1 pr-3 font-medium">Costo</th>
                        <th className="py-1 pr-3 font-medium">Tipo</th>
                        <th className="py-1 pr-3 font-medium">Estado</th>
                        <th className="py-1 pr-3 font-medium">Duración</th>
                        <th className="py-1 pr-3 font-medium" title="Extraídas / nuevas / duplicadas / actualizadas / descartadas">
                          Ext / Nuev / Dup / Act / Desc
                        </th>
                        <th className="py-1 pr-3 font-medium">Guardadas</th>
                        <th className="py-1 pr-3 font-medium">Gemini</th>
                        <th className="py-1 font-medium">Cola</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.runs.map((r) => (
                        <tr key={r.id} className="border-t border-border align-top">
                          <td className="py-1.5 pr-3" title={`Apify ${r.apify_run_id} · ${r.webhook_deliveries} entrega(s)`}>
                            {formatDate(r.started_at)}
                          </td>
                          <td className="py-1.5 pr-3">
                            {r.account_id ? (accounts.find((a) => a.id === r.account_id)?.label ?? (accountsData ? 'Eliminada' : '…')) : '—'}
                          </td>
                          <td className="py-1.5 pr-3 tabular-nums">{r.cost_usd == null ? '—' : `$${Number(r.cost_usd).toFixed(3)}`}</td>
                          <td className="py-1.5 pr-3">{KIND_LABEL[r.run_kind] ?? r.run_kind}</td>
                          <td className="py-1.5 pr-3">
                            <span className={cn('rounded-full px-2 py-0.5 font-medium', STATUS_STYLE[r.status])}>
                              {STATUS_LABEL[r.status]}
                            </span>
                            {(r.error_messages.length > 0 || r.processing_skipped_reason || r.alerts.length > 0) && (
                              <p className="mt-1 max-w-xs text-[0.7rem] text-muted-foreground">
                                {[r.processing_skipped_reason, ...r.alerts, ...r.error_messages].filter(Boolean).join(' · ')}
                              </p>
                            )}
                          </td>
                          <td className="py-1.5 pr-3">
                            {r.duration_ms != null ? `${(r.duration_ms / 1000).toFixed(1)} s` : '—'}
                          </td>
                          <td className="py-1.5 pr-3 tabular-nums">
                            {r.posts_extracted} / {r.posts_new} / {r.posts_duplicate} / {r.posts_updated} /{' '}
                            {r.posts_discarded}
                          </td>
                          <td className="py-1.5 pr-3 tabular-nums">
                            {r.posts_saved}
                            {r.posts_failed > 0 && <span className="text-destructive"> ({r.posts_failed} err)</span>}
                          </td>
                          <td className="py-1.5 pr-3 tabular-nums">{r.gemini_requests}</td>
                          <td className="py-1.5 tabular-nums">{r.backlog_pending ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </section>
  )
}
