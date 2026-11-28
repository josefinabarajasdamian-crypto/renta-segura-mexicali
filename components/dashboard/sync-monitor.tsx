'use client'

import { useCallback, useEffect, useState } from 'react'
import { Activity, ChevronDown, Loader2, RefreshCw, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

interface SyncRun {
  id: string
  apify_run_id: string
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
  status: 'pending' | 'ok' | 'error'
  consecutive_errors: number
  last_error: string | null
}

interface SyncStatus {
  runs: SyncRun[]
  checkpoints: Checkpoint[]
  queue: Record<'pending' | 'processing' | 'error' | 'needs_manual_review', number>
}

// Con corridas cada 15 min y onlyPostsNewerThan = "1 hour", más de 45 min
// sin éxito significa que la ventana de solapamiento ya no cubre el hueco.
const GAP_WARNING_MS = 45 * 60 * 1000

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

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/apify/sync-status', { cache: 'no-store' })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error || 'No se pudo cargar el estado')
      setData(body as SyncStatus)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo cargar el estado')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open && !data) void load()
  }, [open, data, load])

  const now = Date.now()
  const gapGroups = (data?.checkpoints ?? []).filter(
    (c) => !c.last_success_at || now - new Date(c.last_success_at).getTime() > GAP_WARNING_MS,
  )
  const errorGroups = (data?.checkpoints ?? []).filter((c) => c.consecutive_errors > 0)
  const hasAlert = gapGroups.length > 0 || errorGroups.length > 0 || (data?.queue.error ?? 0) > 0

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
          <div className="flex items-center justify-between gap-2">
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
            <Button variant="outline" size="sm" className="gap-1.5" onClick={load} disabled={loading}>
              {loading ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              Actualizar
            </Button>
          </div>

          {error && <p className="text-sm text-destructive">{error}</p>}

          {data && (
            <>
              {gapGroups.length > 0 && (
                <p className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
                  {gapGroups.length} grupo(s) sin extracción exitosa en más de 45 min: puede haber publicaciones
                  fuera de la ventana de solapamiento. Lanza una extracción con fecha &quot;Desde&quot; para cubrir el
                  hueco.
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
                          <th className="py-1 pr-3 font-medium">Post más reciente</th>
                          <th className="py-1 font-medium">Errores seguidos</th>
                        </tr>
                      </thead>
                      <tbody>
                        {data.checkpoints.map((c) => (
                          <tr key={c.group_key} className="border-t border-border">
                            <td className="py-1.5 pr-3">{c.group_title || c.group_key}</td>
                            <td className="py-1.5 pr-3">{formatDate(c.last_success_at)}</td>
                            <td className="py-1.5 pr-3">{formatDate(c.newest_post_at)}</td>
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
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  Últimas corridas
                </h3>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="text-left text-muted-foreground">
                      <tr>
                        <th className="py-1 pr-3 font-medium">Inicio</th>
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
                            <span className={cn('rounded-full px-2 py-0.5 font-medium', STATUS_STYLE[r.status])}>
                              {STATUS_LABEL[r.status]}
                            </span>
                            {(r.error_messages.length > 0 || r.processing_skipped_reason) && (
                              <p className="mt-1 max-w-xs text-[0.7rem] text-muted-foreground">
                                {[r.processing_skipped_reason, ...r.error_messages].filter(Boolean).join(' · ')}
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
