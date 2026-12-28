'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ExternalLink, Loader2, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, apiFetchJson, postWithBudgetConfirm } from '@/lib/client-fetch'
import type { GroupView } from '@/lib/apify-sync/account-service'
import { maxMonthlyCostUsd, RESULTS_LIMITS } from '@/lib/apify-sync/control'
import { cn } from '@/lib/utils'

/** Estado de extracción del grupo (fb_group_checkpoints). */
export interface GroupCheckpoint {
  group_key: string
  group_title: string | null
  last_success_at: string | null
  covered_until: string | null
  needs_recovery: boolean
  recovery_from: string | null
  recovery_blocked: boolean
  consecutive_errors: number
  last_error: string | null
}

interface GroupsResponse {
  groups: GroupView[]
  defaultLimit: number | null
  usdPerPost: number
  intervalMinutes: number | null
  writable: boolean
}

const field =
  'h-9 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none ring-ring/40 placeholder:text-muted-foreground focus-visible:ring-2'
const date = (v: string | null) => (v ? new Date(v).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) : '—')
const usd = (n: number) => `$${n.toFixed(2)}`
const KIND: Record<string, string> = { scheduled: 'Programada', manual: 'Manual', recovery: 'Recuperación' }

function status(g: GroupView, c: GroupCheckpoint | undefined): { text: string; alert?: boolean } {
  if (g.status === 'paused') return { text: 'En pausa' }
  if (!c?.last_success_at) return { text: 'Aún sin extracciones' }
  if (c.consecutive_errors > 0) return { text: `${c.consecutive_errors} error(es) seguidos`, alert: true }
  if (c.recovery_blocked) return { text: 'Con hueco: usa "Desde"', alert: true }
  return { text: `Último éxito: ${date(c.last_success_at)}${c.needs_recovery ? ` · hueco desde ${date(c.recovery_from)}` : ''}` }
}

export function FbGroups({ checkpoints, version, onChanged }: { checkpoints: GroupCheckpoint[]; version: unknown; onChanged: () => Promise<void> }) {
  const [data, setData] = useState<GroupsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  const [url, setUrl] = useState('')
  const [editing, setEditing] = useState<{ key: string; name: string } | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await apiFetchJson<GroupsResponse>('/api/apify/groups', { timeoutMs: 45_000 }))
      setError(null)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cargar los grupos')
    }
  }, [])

  // `version` cambia cada vez que el panel recarga su estado.
  useEffect(() => {
    void load()
  }, [load, version])

  async function send(key: string, body: Record<string, unknown>, question?: string): Promise<boolean> {
    if (question && !window.confirm(question)) return false
    setBusy(key)
    setNotice(null)
    try {
      const res = await postWithBudgetConfirm<{ ok?: boolean; message: string }>('/api/apify/groups', body, (w) => window.confirm(w), 60_000)
      setNotice(res ? { ok: res.ok !== false, text: res.message } : { ok: true, text: 'Sin cambios.' })
      return res !== null
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : 'No se pudo completar la operación' })
      return false
    } finally {
      await onChanged()
      setBusy(null)
    }
  }

  async function add(e: FormEvent) {
    e.preventDefault()
    if (await send('add', { action: 'add', url })) setUrl('')
  }

  const groups = data?.groups ?? []
  const limit = data?.defaultLimit ?? 0
  const monthly = (posts: number) =>
    data?.intervalMinutes ? maxMonthlyCostUsd({ groups: 1, runs: 1, maxPosts: posts }, data.intervalMinutes, data.usdPerPost) : null
  const extra = monthly(limit)
  const total = groups.reduce((n, g) => n + (g.status === 'active' ? (g.monthlyUsd ?? 0) : 0), 0)
  const locked = busy !== null || !data?.writable
  const titles = new Map(checkpoints.map((c) => [c.group_key, c]))
  const title = (g: GroupView) => g.name ?? titles.get(g.group_key)?.group_title ?? g.group_key.slice(2)
  // Un mismo grupo puede tener dos enlaces (con nombre y con número): no se
  // duplican anuncios, pero se pagaría dos veces por las mismas publicaciones.
  const repeated = (g: GroupView) => {
    const t = titles.get(g.group_key)?.group_title
    return g.status === 'active' && t ? groups.some((o) => o !== g && o.status === 'active' && titles.get(o.group_key)?.group_title === t) : false
  }

  return (
    <div className="space-y-3 text-xs">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold uppercase tracking-wide text-muted-foreground">Grupos de Facebook</h3>
        {total > 0 && <span className="text-muted-foreground">Todos los activos: hasta {usd(total)}/mes</span>}
      </div>

      <form onSubmit={add} className="flex flex-wrap items-center gap-2">
        <input
          required
          type="text"
          inputMode="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="Pega el enlace de un grupo de Facebook"
          aria-label="Enlace del grupo de Facebook"
          className={cn(field, 'min-w-0 flex-1 basis-56')}
        />
        <Button type="submit" size="sm" variant="outline" className="h-9" disabled={locked || !url.trim()}>
          {busy === 'add' ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
          Agregar grupo
        </Button>
        {url.trim() && extra !== null && (
          <p className="w-full text-muted-foreground">
            Este grupo sumaría hasta {usd(extra)}/mes ({limit} publicaciones por corrida). Total: hasta {usd(total + extra)}/mes.
          </p>
        )}
      </form>

      {error && <p className="text-destructive">{error}</p>}
      {notice && (
        <p role="status" className={notice.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'}>
          {notice.text}
        </p>
      )}
      {!data && !error && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Cargando grupos" />}
      {data && groups.length === 0 && <p className="text-muted-foreground">Todavía no hay grupos.</p>}

      <ul className="divide-y divide-border rounded-xl border border-border empty:hidden">
        {groups.map((g) => {
          const state = status(g, titles.get(g.group_key))
          const h = g.history
          return (
            <li key={g.group_key} className={cn('space-y-2 p-3', g.status === 'paused' && 'bg-muted/40')}>
              {editing?.key === g.group_key ? (
                <form
                  className="flex flex-wrap gap-2"
                  onSubmit={async (e) => {
                    e.preventDefault()
                    if (await send(g.group_key, { action: 'update', key: g.group_key, name: editing.name })) setEditing(null)
                  }}
                >
                  <input
                    autoFocus
                    maxLength={80}
                    value={editing.name}
                    onChange={(e) => setEditing({ key: g.group_key, name: e.target.value })}
                    placeholder="Nombre (vacío = el de Facebook)"
                    aria-label="Nombre del grupo"
                    className={cn(field, 'min-w-0 flex-1 basis-48')}
                  />
                  <Button type="submit" size="sm" className="h-9" disabled={locked}>
                    Guardar
                  </Button>
                  <Button type="button" size="sm" variant="outline" className="h-9" onClick={() => setEditing(null)}>
                    Cancelar
                  </Button>
                </form>
              ) : (
                <p className="text-sm font-semibold text-foreground">
                  <a href={g.url} target="_blank" rel="noopener noreferrer" className="break-words hover:underline">
                    {title(g)} <ExternalLink className="inline size-3 text-muted-foreground" />
                  </a>
                </p>
              )}
              <p className={state.alert ? 'text-destructive' : 'text-muted-foreground'} title={titles.get(g.group_key)?.last_error ?? undefined}>
                {state.text}
                {g.status === 'active' && g.monthlyUsd !== null && ` · hasta ${usd(g.monthlyUsd)}/mes`}
              </p>
              {repeated(g) && (
                <p className="text-amber-700 dark:text-amber-400">
                  Parece el mismo grupo que otro de la lista, con un enlace distinto. Pausa uno para no pagar doble.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-muted-foreground">
                  Máximo
                  <select
                    className="rounded-lg border border-border bg-background px-2 py-1 text-foreground"
                    value={g.results_limit ?? ''}
                    disabled={locked}
                    onChange={(e) => send(g.group_key, { action: 'update', key: g.group_key, limit: e.target.value === '' ? null : Number(e.target.value) })}
                  >
                    <option value="">general ({limit})</option>
                    {[...new Set([...RESULTS_LIMITS, ...(g.results_limit === null ? [] : [g.results_limit])])]
                      .sort((a, b) => a - b)
                      .map((n) => (
                        <option key={n} value={n}>
                          {n} por corrida
                        </option>
                      ))}
                  </select>
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  onClick={() => send(g.group_key, { action: g.status === 'active' ? 'pause' : 'resume', key: g.group_key })}
                >
                  {busy === g.group_key ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : g.status === 'active' ? (
                    <Pause className="size-3.5" />
                  ) : (
                    <Play className="size-3.5" />
                  )}
                  {g.status === 'active' ? 'Pausar' : 'Reactivar'}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  aria-label={`Editar nombre de ${title(g)}`}
                  onClick={() => setEditing({ key: g.group_key, name: g.name ?? '' })}
                >
                  <Pencil className="size-3.5" />
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  aria-label={`Eliminar ${title(g)}`}
                  onClick={() =>
                    send(
                      g.group_key,
                      { action: 'delete', key: g.group_key },
                      `¿Eliminar "${title(g)}" de la lista? Deja de extraerse; sus publicaciones e historial se conservan.`,
                    )
                  }
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
              {h && (h.posts_total > 0 || h.recent.length > 0) && (
                <details>
                  <summary className="cursor-pointer text-muted-foreground">
                    Historial: {h.posts_total} publicaciones, {h.saved_total} guardadas
                  </summary>
                  <div className="mt-2 space-y-2">
                    {h.runs_30d > 0 && (
                      <p className="text-muted-foreground">
                        Últimos 30 días: {h.runs_30d} corridas, {h.extracted_30d} extraídas, {h.new_30d} nuevas
                        {h.cost_30d === null ? '' : `, ${usd(Number(h.cost_30d))}`}.
                      </p>
                    )}
                    {h.recent.length === 0 ? (
                      <p className="text-muted-foreground">El detalle por corrida empieza con la próxima extracción.</p>
                    ) : (
                      <ul className="space-y-1 tabular-nums">
                        {h.recent.map((r) => (
                          <li key={r.at}>
                            {date(r.at)} · {KIND[r.kind] ?? r.kind} · {r.extracted} extraídas, {r.new} nuevas
                            {r.truncated && ' · llegó al máximo'}
                            {r.cost !== null && ` · $${Number(r.cost).toFixed(3)}`}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </details>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
