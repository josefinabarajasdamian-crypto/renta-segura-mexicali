'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ExternalLink, Loader2, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, apiFetchJson } from '@/lib/client-fetch'
import type { GroupView } from '@/lib/apify-sync/account-service'
import { RESULTS_LIMITS } from '@/lib/apify-sync/control'
import type { DailyPlan, Decision } from '@/lib/apify-sync/planner'
import type { Projection } from '@/lib/apify-sync/projection'
import { totalsOf, type DayResult, type Totals } from '@/lib/apify-sync/results'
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
  runHour: number | null
  plan: {
    status: 'draft' | 'blocked' | 'running' | 'done' | 'stopped'
    reason: string | null
    budget: DailyPlan['budget'] | null
    decisions: Decision[]
    projection?: Projection
  } | null
  writable: boolean
}

const field =
  'h-9 rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none ring-ring/40 placeholder:text-muted-foreground focus-visible:ring-2'
const date = (v: string | null) => (v ? new Date(v).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) : '—')
const usd = (n: number) => `$${n.toFixed(n < 0.1 ? 3 : 2)}`
const pct = (n: number) => `${Math.round(n * 100)}%`
const STAGE = { explorando: 'En prueba', rindiendo: 'Rinde', improductivo: 'Aporta poco', redundante: 'Repite a otro' } as const
const KIND: Record<string, string> = { scheduled: 'Programada', manual: 'Manual', recovery: 'Recuperación' }

function status(g: GroupView, c: GroupCheckpoint | undefined): { text: string; alert?: boolean } {
  if (g.status === 'paused') return { text: 'En pausa' }
  if (!c?.last_success_at) return { text: 'Aún sin extracciones' }
  if (c.consecutive_errors > 0) return { text: `${c.consecutive_errors} error(es) seguidos`, alert: true }
  return { text: `Última extracción: ${date(c.last_success_at)}` }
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
      const res = await apiFetchJson<{ ok?: boolean; message: string }>('/api/apify/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: 60_000,
      })
      setNotice({ ok: res.ok !== false, text: res.message })
      return true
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
  const plan = data?.plan ?? null
  const sum = (pick: (g: GroupView) => number) => groups.reduce((n, g) => n + pick(g), 0)
  const paid = sum((g) => g.performance?.extracted ?? 0)
  const useful = sum((g) => g.performance?.useful ?? 0)
  const spent = sum((g) => (g.usdPerUseful ?? 0) * (g.performance?.useful ?? 0))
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
        {url.trim() && (
          <p className="w-full text-muted-foreground">
            No sube tu gasto: comparte el presupuesto. Empezará con una muestra de hasta {plan?.budget ? Math.max(3, plan.budget.exploration) : 3} publicaciones
            al día.
          </p>
        )}
      </form>

      {plan && (
        <div className="space-y-1 rounded-xl bg-muted/50 p-3">
          <p className="font-semibold text-foreground">
            {plan.status === 'draft' ? 'Próximo plan' : plan.status === 'blocked' ? 'Sin plan' : 'Plan de hoy'}
            {plan.budget && `: ${plan.decisions.reduce((n, d) => n + d.posts, 0)} publicaciones, hasta ${usd(plan.budget.estimatedUsd)}`}
          </p>
          {plan.budget && (
            <p className="text-muted-foreground">
              Quedan {usd(plan.budget.leftUsd)} para {plan.budget.daysLeft} día(s): {usd(plan.budget.todayUsd)} por día.
            </p>
          )}
          {plan.projection && plan.projection.posts > 0 && (
            <p className="text-muted-foreground">
              Resto del ciclo, en conjunto: unas {plan.projection.posts} publicaciones por {usd(plan.projection.usd)} (
              {plan.projection.groups
                .map((p) => {
                  const g = groups.find((x) => x.group_key === p.group_key)
                  return `${g ? title(g) : p.group_key}: ${p.posts}`
                })
                .join('; ')}
              ).
            </p>
          )}
          {plan.reason && <p className="text-destructive">{plan.reason}</p>}
        </div>
      )}
      {paid > 0 && (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4">
          {[
            ['Propiedades útiles (30 días)', String(useful)],
            ['Costo por propiedad', useful > 0 ? usd(spent / useful) : '—'],
            ['Aprovechamiento', pct(useful / paid)],
            ['Pagadas y repetidas', String(sum((g) => (g.performance?.repeated ?? 0) + (g.performance?.duplicates ?? 0)))],
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="font-semibold tabular-nums text-foreground">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <DailyResults name={(key) => { const g = groups.find((x) => x.group_key === key); return g ? title(g) : key.slice(2) }} />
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
          const perf = g.performance
          const today = plan?.decisions.find((d) => d.group_key === g.group_key)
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
              </p>
              {perf && perf.extracted > 0 && (
                <p className="text-foreground">
                  <span className="font-semibold">{perf.useful} propiedades útiles</span> de {perf.extracted} publicaciones ({pct(perf.useful / perf.extracted)})
                  {g.usdPerUseful !== null && ` · ${usd(g.usdPerUseful)} cada una`}
                  <span className="block text-muted-foreground">
                    {perf.approved ?? 0} aprobadas · {perf.potential ?? 0} por revisar · {perf.brand_new ?? 0} recién publicadas al llegar
                    {(perf.recovered ?? 0) > 0 && ` · ${perf.recovered} recuperadas del historial`}
                    {(perf.doubtful ?? 0) > 0 && ` · ${perf.doubtful} en duda`}
                  </span>
                </p>
              )}
              {today && g.status === 'active' && (
                <p className="text-muted-foreground">
                  <span
                    className={cn(
                      'font-medium',
                      today.stage === 'improductivo' || today.stage === 'redundante' ? 'text-amber-700 dark:text-amber-400' : 'text-foreground',
                    )}
                  >
                    {STAGE[today.stage]}
                  </span>
                  {' · '}
                  {today.posts > 0 ? `${today.posts} en el plan` : 'hoy descansa'} · {today.why}
                  {today.saturated && ' · publica más de lo que cabe en el presupuesto'}
                </p>
              )}
              {repeated(g) && (
                <p className="text-amber-700 dark:text-amber-400">
                  Parece el mismo grupo que otro de la lista, con un enlace distinto. Pausa uno para no pagar doble.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-muted-foreground">
                  Prioridad
                  <select
                    className="rounded-lg border border-border bg-background px-2 py-1 text-foreground"
                    value={g.priority}
                    disabled={locked}
                    onChange={(e) => send(g.group_key, { action: 'update', key: g.group_key, priority: Number(e.target.value) })}
                  >
                    <option value={3}>alta</option>
                    <option value={2}>normal</option>
                    <option value={1}>baja</option>
                  </select>
                </label>
                <label className="flex items-center gap-1.5 text-muted-foreground">
                  Máximo
                  <select
                    className="rounded-lg border border-border bg-background px-2 py-1 text-foreground"
                    value={g.results_limit ?? ''}
                    disabled={locked}
                    onChange={(e) => send(g.group_key, { action: 'update', key: g.group_key, limit: e.target.value === '' ? null : Number(e.target.value) })}
                  >
                    <option value="">automático</option>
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
                    {perf && perf.useful > 0 && (
                      <p className="text-muted-foreground">
                        {perf.zones} zonas · llegan {perf.freshness_hours === null ? '—' : `${perf.freshness_hours} h`} después de publicarse ·{' '}
                        {perf.unique_posts} únicas, {perf.duplicates + perf.repeated} repetidas · {perf.demands} solicitudes
                        {perf.posts_per_day !== null && ` · publica unas ${Math.round(perf.posts_per_day)} al día`}
                      </p>
                    )}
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

/** Lo que se pidió y lo que dio cada día. Se consulta al abrirlo. */
function DailyResults({ name }: { name: (key: string) => string }) {
  const [data, setData] = useState<{ days: DayResult[]; totals: Totals } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const line = (t: Totals) =>
    [
      `${t.posts} publicaciones`,
      `${t.useful} útiles`,
      t.usd === null ? 'costo por confirmar' : `${usd(t.usd)}${t.usdPerUseful === null ? '' : ` (${usd(t.usdPerUseful)} por útil)`}`,
      t.freshnessHours === null ? null : `llegan a las ${t.freshnessHours} h`,
      `${t.repeated} repetidas, ${t.crossDuplicates} de otro grupo`,
      t.doubtful > 0 ? `${t.doubtful} en duda` : null,
    ]
      .filter(Boolean)
      .join(' · ')
  return (
    <details
      onToggle={(e) => {
        if (!e.currentTarget.open) return
        apiFetchJson<{ days: DayResult[]; totals: Totals }>('/api/apify/results?days=7', { timeoutMs: 30_000 })
          .then((d) => {
            setData(d)
            setError(null)
          })
          .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudieron cargar los resultados'))
      }}
    >
      <summary className="cursor-pointer font-medium text-foreground">Resultados de los últimos 7 días</summary>
      <div className="mt-2 space-y-2 tabular-nums">
        {error && <p className="text-destructive">{error}</p>}
        {!data && !error && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Cargando resultados" />}
        {data?.days.length === 0 && <p className="text-muted-foreground">Todavía no hay extracciones en estos días.</p>}
        {data && data.days.length > 0 && <p className="font-semibold text-foreground">Total: {line(data.totals)}</p>}
        {data?.days.map((d) => (
          <div key={d.day} className="space-y-0.5 border-t border-border pt-2">
            <p className="text-foreground">
              <span className="font-semibold">{d.day}</span> · {line(d.totals)}
            </p>
            {d.note && <p className="text-amber-700 dark:text-amber-400">{d.note}</p>}
            <ul className="text-muted-foreground">
              {d.plan?.decisions.map((x) => (
                <li key={x.group_key}>
                  {name(x.group_key)}: {x.posts} planeadas · {x.why}
                </li>
              ))}
              {d.runs.map((r) => (
                <li key={`${r.run_id}${r.group_key}`}>
                  {date(r.started_at)} · {r.group_key ? name(r.group_key) : 'Sin publicaciones'} · {KIND[r.kind] ?? r.kind}
                  {r.status === 'failed' && ' · falló'} · {line(totalsOf([r]))}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </details>
  )
}
