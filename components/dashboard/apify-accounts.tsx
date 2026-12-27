'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { CircleCheck, Loader2, Pause, Pencil, PlugZap, Plus, Trash2, TriangleAlert, Wrench } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, apiFetchJson } from '@/lib/client-fetch'
import type { AccountView } from '@/lib/apify-sync/account-service'
import { cn } from '@/lib/utils'

interface HistoryRow {
  account_id: string
  month: string
  runs: number
  failed: number
  posts: number
  saved: number
  cost_usd: number
  runs_without_cost: number
}

interface AccountsResponse {
  accounts: AccountView[]
  history: HistoryRow[]
  writable: boolean
}

const TERMS_URL = 'https://docs.apify.com/legal/general-terms-and-conditions'
const inputClass =
  'h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none ring-ring/40 placeholder:text-muted-foreground focus-visible:ring-2'

const usd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toFixed(2)}`)
// Solo la fecha, sin moverla de día por la zona horaria.
const monthLabel = (iso: string) =>
  new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('es-MX', { month: 'short', year: 'numeric', timeZone: 'UTC' })
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString('es-MX') : '—')

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-1 text-xs font-medium text-foreground">
      {label}
      {children}
      {hint && <span className="font-normal text-muted-foreground">{hint}</span>}
    </label>
  )
}

/** Alta (sin `account`) o edición de una cuenta. El token nunca se muestra. */
function AccountForm({
  account,
  busy,
  onSubmit,
  onCancel,
}: {
  account?: AccountView
  busy: boolean
  onSubmit: (body: Record<string, unknown>) => void
  onCancel: () => void
}) {
  const [label, setLabel] = useState(account?.label ?? '')
  const [token, setToken] = useState('')
  const [taskId, setTaskId] = useState('')
  const [budget, setBudget] = useState(account ? (account.budgetUsd?.toString() ?? '') : '4')
  const [autoPause, setAutoPause] = useState(account?.autoPause ?? true)
  const [authorized, setAuthorized] = useState(false)
  const [authorizationRef, setAuthorizationRef] = useState('')

  function submit(e: FormEvent) {
    e.preventDefault()
    const limits = { budgetUsd: budget.trim() === '' ? null : Number(budget), autoPause }
    if (!account) {
      onSubmit({ action: 'create', label, token, taskId, authorized, authorizationRef, ...limits })
      return
    }
    // Solo se envía lo que cambió: así los límites de Vercel no pasan al panel sin querer.
    const limitsChanged = limits.budgetUsd !== account.budgetUsd || autoPause !== account.autoPause
    onSubmit({ action: 'update', id: account.id, label, ...(token ? { token } : {}), ...(limitsChanged ? limits : {}) })
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3" autoComplete="off">
      <p className="text-sm font-semibold text-foreground">{account ? `Editar "${account.label}"` : 'Agregar cuenta de Apify'}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nombre">
          <input required maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ej. Cuenta del negocio" className={inputClass} />
        </Field>
        <Field
          label={account ? 'Token nuevo (opcional)' : 'Token de API'}
          hint={account ? 'Déjalo vacío para conservar el actual.' : 'En Apify: Settings → API & Integrations. Se guarda cifrado y no se vuelve a mostrar.'}
        >
          <input
            required={!account}
            type="password"
            name="apify-token"
            autoComplete="new-password"
            spellCheck={false}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="apify_api_…"
            className={inputClass}
          />
        </Field>
        <Field label="Tope de consumo por ciclo (USD)" hint="Vacío = sin tope.">
          <input type="number" min="0.01" step="0.01" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} className={inputClass} />
        </Field>
        {!account && (
          <Field label="ID de la Task (opcional)" hint="Vacío: se crea una copiando los grupos y límites de la cuenta activa.">
            <input value={taskId} onChange={(e) => setTaskId(e.target.value)} className={inputClass} />
          </Field>
        )}
      </div>
      <label className="flex items-center gap-2 text-xs text-foreground">
        <input type="checkbox" checked={autoPause} onChange={(e) => setAutoPause(e.target.checked)} className="size-4" />
        Pausar la extracción automáticamente al llegar al tope
      </label>
      {!account && (
        <div className="space-y-2 rounded-lg bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200">
          <p>
            Los{' '}
            <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" className="font-semibold underline">
              términos de Apify
            </a>{' '}
            (4.3) no permiten que una persona use varias cuentas sin su autorización. Si no la tienes, podrían suspender todas.
          </p>
          <label className="flex items-start gap-2 font-medium">
            <input required type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} className="mt-0.5 size-4 shrink-0" />
            Confirmo que Apify autorizó el uso de esta cuenta adicional. Quedará registrado con mi correo y la fecha.
          </label>
          <input
            maxLength={200}
            value={authorizationRef}
            onChange={(e) => setAuthorizationRef(e.target.value)}
            placeholder="Referencia: número de ticket o fecha del correo (opcional)"
            aria-label="Referencia de la autorización"
            className={inputClass}
          />
        </div>
      )}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy || (!account && !authorized)}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          {account ? 'Guardar cambios' : 'Validar y registrar'}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          Cancelar
        </Button>
      </div>
    </form>
  )
}

function UsageBar({ account }: { account: AccountView }) {
  const { usage, budgetUsd } = account
  if (!usage) return <p className="text-muted-foreground">Consumo no disponible.</p>
  const caps = [budgetUsd, usage.limitUsd].filter((n): n is number => n !== null)
  const cap = caps.length > 0 ? Math.min(...caps) : null
  const pct = cap ? Math.min(100, (usage.usedUsd / cap) * 100) : 0
  return (
    <div className="space-y-1">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 sm:grid-cols-4">
        {[
          ['Saldo disponible', usd(usage.remainingUsd)],
          ['Consumo del ciclo', usd(usage.usedUsd)],
          ['Tope', budgetUsd === null ? 'sin tope' : `${usd(budgetUsd)}${account.autoPause ? ' (corte auto.)' : ''}`],
          ['Renueva', day(usage.cycleEnd)],
        ].map(([k, v]) => (
          <div key={k}>
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="font-semibold tabular-nums text-foreground">{v}</dd>
          </div>
        ))}
      </dl>
      {cap !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted" role="img" aria-label={`${Math.round(pct)}% del límite usado`}>
          <div className={cn('h-full', pct >= 100 ? 'bg-destructive' : pct >= 80 ? 'bg-amber-500' : 'bg-emerald-600')} style={{ width: `${pct}%` }} />
        </div>
      )}
      {usage.stale && <p className="text-amber-700 dark:text-amber-400">Apify no respondió: es el último dato guardado.</p>}
    </div>
  )
}

export function ApifyAccounts({
  onChanged,
  onAccounts,
}: {
  onChanged: () => Promise<void>
  /** Para nombrar las cuentas en el resto del panel. */
  onAccounts: (accounts: AccountView[]) => void
}) {
  const [data, setData] = useState<AccountsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [form, setForm] = useState<{ mode: 'create' } | { mode: 'edit'; id: string } | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const next = await apiFetchJson<AccountsResponse>('/api/apify/accounts', { timeoutMs: 30_000 })
      setData(next)
      onAccounts(next.accounts)
      setError(null)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las cuentas')
    }
  }, [onAccounts])

  useEffect(() => {
    void load()
  }, [load])

  async function send(key: string, body: Record<string, unknown>, question?: string) {
    if (question && !window.confirm(question)) return
    setBusy(key)
    setNotice(null)
    try {
      const res = await apiFetchJson<{ ok?: boolean; message: string }>('/api/apify/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: 60_000,
      })
      setNotice({ ok: res.ok !== false, text: res.message })
      // Con el formulario se va también el token de la memoria del navegador.
      setForm(null)
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : 'No se pudo completar la operación' })
    } finally {
      await Promise.all([load(), onChanged()])
      setBusy(null)
    }
  }

  const accounts = data?.accounts ?? []
  const active = accounts.find((a) => a.isActive)
  const names = new Map(accounts.map((a) => [a.id, a.label]))
  const locked = busy !== null || !data?.writable

  function activate(a: AccountView) {
    void send(
      a.id,
      { action: 'activate', id: a.id },
      `¿Usar "${a.label}" en lugar de "${active?.label ?? 'la actual'}"?\n\n` +
        `• Se pausará la extracción de "${active?.label ?? 'la actual'}".\n• La de "${a.label}" no se enciende sola.\n` +
        (a.isOriginal ? '' : '• Continúa solo si Apify autorizó esta cuenta adicional.'),
    )
  }

  return (
    <div className="space-y-3 rounded-xl border border-border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">Cuentas de Apify</h3>
        {data && form?.mode !== 'create' && (
          <Button size="sm" variant="outline" disabled={locked} onClick={() => setForm({ mode: 'create' })}>
            <Plus className="size-3.5" />
            Agregar cuenta
          </Button>
        )}
      </div>

      {error && <p className="text-destructive">{error}</p>}
      {!data && !error && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-label="Cargando cuentas" />}
      {data && !data.writable && <p className="text-muted-foreground">Solo lectura en vistas previas: comparten las cuentas con producción.</p>}
      {notice && (
        <p role="status" className={notice.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'}>
          {notice.text}
        </p>
      )}
      {form?.mode === 'create' && (
        <AccountForm busy={busy === 'create'} onSubmit={(body) => send('create', body)} onCancel={() => setForm(null)} />
      )}

      {accounts.map((a) =>
        form?.mode === 'edit' && form.id === a.id ? (
          <AccountForm key={a.id} account={a} busy={busy === a.id} onSubmit={(body) => send(a.id, body)} onCancel={() => setForm(null)} />
        ) : (
          <article key={a.id} className={cn('space-y-2.5 rounded-xl border p-3', a.isActive ? 'border-primary/50 bg-primary/5' : 'border-border')}>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-sm font-semibold text-foreground">{a.label}</span>
              {a.isActive && <span className="rounded-full bg-primary px-2 py-0.5 text-[0.7rem] font-semibold text-primary-foreground">Activa</span>}
              <span className="text-muted-foreground">
                {a.username ? `@${a.username}` : ''} {a.credentials === 'vercel' ? '· credenciales en Vercel' : ''}
              </span>
              <span className={cn('ml-auto inline-flex items-center gap-1 font-medium', a.connection.ok === false ? 'text-destructive' : a.connection.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground')}>
                {a.connection.ok === false ? <TriangleAlert className="size-3.5" /> : a.connection.ok ? <CircleCheck className="size-3.5" /> : null}
                {a.connection.ok === false ? 'Con problemas' : a.connection.ok ? 'Conectada' : 'Sin comprobar'}
              </span>
            </div>
            {a.connection.ok === false && a.connection.detail && <p className="text-destructive">{a.connection.detail}</p>}
            <UsageBar account={a} />
            <p className="text-muted-foreground">
              Extracción programada: {a.scheduleEnabled === null ? 'sin datos' : a.scheduleEnabled ? 'activa' : 'en pausa'}
              {a.authorization && ` · Autorización confirmada por ${a.authorization.by ?? '—'} el ${day(a.authorization.at)}${a.authorization.ref ? ` (${a.authorization.ref})` : ''}`}
            </p>
            {!a.isActive && a.scheduleEnabled && (
              <p className="font-medium text-amber-700 dark:text-amber-400">
                Esta cuenta no es la activa, pero su extracción sigue encendida y consume crédito. Páusala.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {!a.isActive && (
                <Button size="sm" disabled={locked || a.connection.ok === false} onClick={() => activate(a)}>
                  {busy === a.id && <Loader2 className="size-3.5 animate-spin" />}
                  Usar esta cuenta
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={locked} onClick={() => send(a.id, { action: 'check', id: a.id })}>
                <PlugZap className="size-3.5" />
                Comprobar conexión
              </Button>
              {!a.isActive && a.scheduleEnabled && (
                <Button size="sm" variant="outline" disabled={locked} onClick={() => send(a.id, { action: 'pause', id: a.id })}>
                  <Pause className="size-3.5" />
                  Pausar
                </Button>
              )}
              {!a.isOriginal && a.connection.ok === false && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={locked}
                  onClick={() => send(a.id, { action: 'prepare', id: a.id }, `¿Crear en "${a.label}" lo que falte (Task, webhook y Schedule en pausa)? No lanza ninguna extracción.`)}
                >
                  <Wrench className="size-3.5" />
                  Preparar
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={locked} onClick={() => setForm({ mode: 'edit', id: a.id })}>
                <Pencil className="size-3.5" />
                Editar
              </Button>
              {!a.isOriginal && !a.isActive && (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={locked}
                  onClick={() =>
                    send(a.id, { action: 'delete', id: a.id }, `¿Eliminar "${a.label}"? Se borran sus credenciales de forma permanente. El historial se conserva.`)
                  }
                >
                  <Trash2 className="size-3.5" />
                  Eliminar
                </Button>
              )}
            </div>
          </article>
        ),
      )}

      {data && data.history.length > 0 && (
        <div>
          <h4 className="mb-1 font-semibold uppercase tracking-wide text-muted-foreground">Historial por cuenta</h4>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead className="text-left text-muted-foreground">
                <tr>
                  {['Mes', 'Cuenta', 'Corridas', 'Publicaciones', 'Guardadas', 'Costo'].map((h) => (
                    <th key={h} className="py-1 pr-3 font-medium">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {data.history.map((h) => (
                  <tr key={`${h.account_id}-${h.month}`} className="border-t border-border">
                    <td className="py-1.5 pr-3">{monthLabel(h.month)}</td>
                    <td className="py-1.5 pr-3">{names.get(h.account_id) ?? 'Cuenta eliminada'}</td>
                    <td className="py-1.5 pr-3">
                      {h.runs}
                      {h.failed > 0 && <span className="text-destructive"> ({h.failed} fallidas)</span>}
                    </td>
                    <td className="py-1.5 pr-3">{h.posts}</td>
                    <td className="py-1.5 pr-3">{h.saved}</td>
                    <td className="py-1.5 pr-3">
                      {h.runs_without_cost === h.runs ? 'sin dato' : usd(h.cost_usd)}
                      {h.runs_without_cost > 0 && h.runs_without_cost < h.runs && (
                        <span className="text-muted-foreground"> + {h.runs_without_cost} corrida(s) sin dato</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  )
}
