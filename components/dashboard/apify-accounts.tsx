'use client'

import { useState, type FormEvent } from 'react'
import { CircleCheck, Loader2, Pause, Pencil, Play, PlugZap, Plus, Trash2, TriangleAlert, Wrench } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, postWithBudgetConfirm } from '@/lib/client-fetch'
import type { AccountView } from '@/lib/apify-sync/account-service'
import { defaultBudgetUsd } from '@/lib/apify-sync/control'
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

export interface AccountsResponse {
  accounts: AccountView[]
  history: HistoryRow[]
  writable: boolean
}

const TERMS_URL = 'https://docs.apify.com/legal/general-terms-and-conditions'
const inputClass =
  'h-9 w-full rounded-lg border border-input bg-background px-2.5 text-sm text-foreground outline-none ring-ring/40 placeholder:text-muted-foreground focus-visible:ring-2'

const usd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${n.toFixed(2)}`)
// Solo la fecha, sin moverla de día por la zona horaria.
const monthLabel = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`).toLocaleDateString('es-MX', { month: 'short', year: 'numeric', timeZone: 'UTC' })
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

function TokenInput({ value, onChange, required }: { value: string; onChange: (v: string) => void; required: boolean }) {
  return (
    <input
      required={required}
      type="password"
      name="apify-token"
      autoComplete="new-password"
      spellCheck={false}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder="apify_api_…"
      className={inputClass}
    />
  )
}

function BudgetInput({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return <input type="number" min="0.01" step="0.01" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} className={inputClass} />
}

interface FormProps {
  busy: boolean
  onSubmit: (body: Record<string, unknown>) => void
  onCancel: () => void
}

/** Alta: nombre, token y autorización. Lo demás lo resuelve el servidor. */
function NewAccountForm({ defaultBudget, busy, onSubmit, onCancel }: FormProps & { defaultBudget: number }) {
  const [label, setLabel] = useState('')
  const [token, setToken] = useState('')
  const [authorized, setAuthorized] = useState(false)
  /** null = usar el predeterminado. */
  const [budget, setBudget] = useState<string | null>(null)

  function submit(e: FormEvent) {
    e.preventDefault()
    const budgetUsd = budget === null ? {} : { budgetUsd: budget.trim() === '' ? null : Number(budget) }
    onSubmit({ action: 'create', label, token, authorized, ...budgetUsd })
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3" autoComplete="off">
      <p className="text-sm font-semibold text-foreground">Agregar cuenta de Apify</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nombre de la cuenta">
          <input required maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Ej. Cuenta del negocio" className={inputClass} />
        </Field>
        <Field label="Token de Apify" hint="En Apify: Settings → API & Integrations. Se guarda cifrado y no se vuelve a mostrar.">
          <TokenInput required value={token} onChange={setToken} />
        </Field>
      </div>
      <div className="space-y-2 rounded-lg bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200">
        <label className="flex items-start gap-2 font-medium">
          <input required type="checkbox" checked={authorized} onChange={(e) => setAuthorized(e.target.checked)} className="mt-0.5 size-4 shrink-0" />
          Confirmo que Apify autorizó el uso de esta cuenta adicional.
        </label>
        <p>
          Sin autorización, sus{' '}
          <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" className="font-semibold underline">
            términos (4.3)
          </a>{' '}
          no permiten varias cuentas y podrían suspenderlas. Se registra tu correo y la fecha.
        </p>
      </div>
      {budget === null ? (
        <p className="text-muted-foreground">
          Se preparan solos los grupos, el horario, los límites y el webhook, copiados del proyecto. Presupuesto: hasta {usd(defaultBudget)} por ciclo, con
          corte automático.{' '}
          <button type="button" className="font-semibold text-primary underline" onClick={() => setBudget(String(defaultBudget))}>
            Cambiar
          </button>
        </p>
      ) : (
        <Field label="Presupuesto por ciclo (USD)" hint="Vacío = sin tope.">
          <BudgetInput value={budget} onChange={setBudget} />
        </Field>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={busy || !authorized}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          {busy ? 'Preparando la cuenta…' : 'Conectar y activar'}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onCancel}>
          Cancelar
        </Button>
      </div>
    </form>
  )
}

/** Edición. El token nunca se muestra. */
function EditAccountForm({ account, busy, onSubmit, onCancel }: FormProps & { account: AccountView }) {
  const [label, setLabel] = useState(account.label)
  const [token, setToken] = useState('')
  const [budget, setBudget] = useState(account.budgetUsd?.toString() ?? '')
  const [autoPause, setAutoPause] = useState(account.autoPause)

  function submit(e: FormEvent) {
    e.preventDefault()
    const limits = { budgetUsd: budget.trim() === '' ? null : Number(budget), autoPause }
    // Solo se envía lo que cambió: así los límites de Vercel no pasan al panel sin querer.
    const limitsChanged = limits.budgetUsd !== account.budgetUsd || autoPause !== account.autoPause
    onSubmit({ action: 'update', id: account.id, label, ...(token ? { token } : {}), ...(limitsChanged ? limits : {}) })
  }

  return (
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-primary/30 bg-primary/5 p-3" autoComplete="off">
      <p className="text-sm font-semibold text-foreground">Editar &quot;{account.label}&quot;</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Nombre">
          <input required maxLength={60} value={label} onChange={(e) => setLabel(e.target.value)} className={inputClass} />
        </Field>
        <Field label="Token nuevo (opcional)" hint="Déjalo vacío para conservar el actual.">
          <TokenInput required={false} value={token} onChange={setToken} />
        </Field>
        <Field label="Presupuesto por ciclo (USD)" hint="Vacío = sin tope.">
          <BudgetInput value={budget} onChange={setBudget} />
        </Field>
      </div>
      <label className="flex items-center gap-2 text-xs text-foreground">
        <input type="checkbox" checked={autoPause} onChange={(e) => setAutoPause(e.target.checked)} className="size-4" />
        Pausar la extracción automáticamente al llegar al tope
      </label>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy && <Loader2 className="size-3.5 animate-spin" />}
          Guardar cambios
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
  data,
  error,
  onChanged,
}: {
  data: AccountsResponse | null
  error: string | null
  /** Recarga cuentas y estado. */
  onChanged: () => Promise<void>
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [form, setForm] = useState<{ mode: 'create' } | { mode: 'edit'; id: string } | null>(null)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)
  /** Cuenta elegida en el selector; sin elegir, la activa. */
  const [chosen, setChosen] = useState<string | null>(null)

  type Result = { ok?: boolean; message: string; id?: string; nextRunAt?: string | null }
  const post = (body: Record<string, unknown>) => postWithBudgetConfirm<Result>('/api/apify/accounts', body, (w) => window.confirm(w), 60_000)

  function show(res: Result | null, before = '') {
    const next = res?.nextRunAt ? ` Próxima corrida: ${new Date(res.nextRunAt).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' })}.` : ''
    const declined = before ? 'La extracción no se activó.' : 'Sin cambios.'
    setNotice({ ok: res?.ok !== false, text: `${before} ${res ? res.message + next : declined}`.trim() })
  }

  async function run(key: string, work: () => Promise<void>) {
    setBusy(key)
    setNotice(null)
    try {
      await work()
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : 'No se pudo completar la operación' })
    } finally {
      await onChanged()
      setBusy(null)
    }
  }

  async function send(key: string, body: Record<string, unknown>, question?: string) {
    if (question && !window.confirm(question)) return
    await run(key, async () => {
      show(await post(body))
      setForm(null)
    })
  }

  /** Alta completa: registra, prepara Apify y, si el presupuesto lo permite, activa. */
  async function connect(body: Record<string, unknown>) {
    await run('create', async () => {
      const added = await post(body)
      // Con el formulario se va también el token de la memoria del navegador.
      setForm(null)
      if (!added?.id) return
      setChosen(added.id)
      if (added.ok === false) return show(added)
      setBusy('activate')
      try {
        show(await post({ action: 'activate_resume', id: added.id }), added.message)
      } catch (err) {
        const why = err instanceof ApiError ? err.message : 'Vuelve a intentarlo.'
        setNotice({ ok: false, text: `${added.message} La extracción no se activó: ${why}` })
      }
    })
  }

  const accounts = data?.accounts ?? []
  const active = accounts.find((a) => a.isActive)
  const selected = accounts.find((a) => a.id === chosen) ?? active
  const names = new Map(accounts.map((a) => [a.id, a.label]))
  const locked = busy !== null || !data?.writable
  const running = Boolean(selected?.isActive && selected.scheduleEnabled)

  return (
    <div className="space-y-3 rounded-xl border border-primary/40 p-3 text-xs">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-0 flex-1 basis-56 flex-col gap-1 text-sm font-semibold text-foreground">
          Cuenta de Apify para extraer
          <select
            className={cn(inputClass, 'font-normal')}
            value={selected?.id ?? ''}
            disabled={busy !== null || accounts.length === 0}
            onChange={(e) => {
              setChosen(e.target.value)
              setNotice(null)
            }}
          >
            {accounts.length === 0 && <option value="">{error ? 'No disponible' : 'Cargando…'}</option>}
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.label}
                {a.isActive ? ' (activa)' : ''}
                {a.usage?.remainingUsd == null ? '' : ` · ${usd(a.usage.remainingUsd)}`}
              </option>
            ))}
          </select>
        </label>
        <Button size="sm" variant="outline" className="h-9" disabled={locked || form?.mode === 'create'} onClick={() => setForm({ mode: 'create' })}>
          <Plus className="size-3.5" />
          Agregar cuenta
        </Button>
      </div>

      {error && <p className="text-destructive">{error}</p>}
      {data && !data.writable && <p className="text-muted-foreground">Solo lectura en vistas previas: comparten las cuentas con producción.</p>}
      {notice && (
        <p role="status" className={notice.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'}>
          {notice.text}
        </p>
      )}
      {form?.mode === 'create' && (
        <NewAccountForm defaultBudget={defaultBudgetUsd(accounts)} busy={busy === 'create'} onSubmit={connect} onCancel={() => setForm(null)} />
      )}

      {selected && form?.mode !== 'create' && (
        <div className="space-y-2.5">
          <UsageBar account={selected} />
          {selected.connection.ok === false && selected.connection.detail && <p className="text-destructive">{selected.connection.detail}</p>}
          {running ? (
            <p className="flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
              <CircleCheck className="size-3.5" />
              Extrayendo con esta cuenta.
            </p>
          ) : (
            <>
              <Button
                className="w-full sm:w-auto"
                disabled={locked || Boolean(selected.blocked)}
                onClick={() => send('activate', { action: 'activate_resume', id: selected.id })}
              >
                {busy === 'activate' ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
                {busy === 'activate' ? 'Conectando y activando…' : 'Conectar y activar'}
              </Button>
              <p className={selected.blocked ? 'text-destructive' : 'text-muted-foreground'}>
                {selected.blocked
                  ? `${selected.blocked}${selected.usage?.cycleEnd ? ` El ciclo se renueva el ${day(selected.usage.cycleEnd)}.` : ''}`
                  : selected.isActive
                    ? 'La extracción está en pausa. Al reactivarla volverá a consumir crédito.'
                    : `Se pausa "${active?.label ?? 'la actual'}" y las extracciones programadas siguen con "${selected.label}", que consumirá su propio crédito.`}
              </p>
            </>
          )}
        </div>
      )}

      {data && (
        <details className="border-t border-border pt-2">
          <summary className="cursor-pointer py-1 font-semibold text-foreground">Administrar cuentas e historial</summary>
          <div className="mt-2 space-y-3">
            {accounts.map((a) =>
              form?.mode === 'edit' && form.id === a.id ? (
                <EditAccountForm key={a.id} account={a} busy={busy === a.id} onSubmit={(body) => send(a.id, body)} onCancel={() => setForm(null)} />
              ) : (
                <article key={a.id} className={cn('space-y-2.5 rounded-xl border p-3', a.isActive ? 'border-primary/50 bg-primary/5' : 'border-border')}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-sm font-semibold text-foreground">{a.label}</span>
                    {a.isActive && <span className="rounded-full bg-primary px-2 py-0.5 text-[0.7rem] font-semibold text-primary-foreground">Activa</span>}
                    <span className="text-muted-foreground">
                      {a.username ? `@${a.username}` : ''} {a.credentials === 'vercel' ? '· credenciales en Vercel' : ''}
                    </span>
                    <span
                      className={cn(
                        'ml-auto inline-flex items-center gap-1 font-medium',
                        a.connection.ok === false ? 'text-destructive' : a.connection.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground',
                      )}
                    >
                      {a.connection.ok === false ? <TriangleAlert className="size-3.5" /> : a.connection.ok ? <CircleCheck className="size-3.5" /> : null}
                      {a.connection.ok === false ? 'Con problemas' : a.connection.ok ? 'Conectada' : 'Sin comprobar'}
                    </span>
                  </div>
                  {a.connection.ok === false && a.connection.detail && <p className="text-destructive">{a.connection.detail}</p>}
                  <UsageBar account={a} />
                  <p className="text-muted-foreground">
                    Extracción programada: {a.scheduleEnabled === null ? 'sin datos' : a.scheduleEnabled ? 'activa' : 'en pausa'}
                    {a.authorization &&
                      ` · Autorización confirmada por ${a.authorization.by ?? '—'} el ${day(a.authorization.at)}${a.authorization.ref ? ` (${a.authorization.ref})` : ''}`}
                  </p>
                  {!a.isActive && a.scheduleEnabled && (
                    <p className="font-medium text-amber-700 dark:text-amber-400">
                      Esta cuenta no es la activa, pero su extracción sigue encendida y consume crédito. Páusala.
                    </p>
                  )}
                  <div className="flex flex-wrap gap-2">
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
                        onClick={() =>
                          send(
                            a.id,
                            { action: 'prepare', id: a.id },
                            `¿Crear en "${a.label}" lo que falte (Task, webhook y Schedule en pausa)? No lanza ninguna extracción.`,
                          )
                        }
                      >
                        <Wrench className="size-3.5" />
                        Preparar
                      </Button>
                    )}
                    <Button size="sm" variant="outline" disabled={locked} onClick={() => setForm({ mode: 'edit', id: a.id })}>
                      <Pencil className="size-3.5" />
                      Editar
                    </Button>
                    {!a.isActive && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={locked || a.connection.ok === false}
                        onClick={() =>
                          send(
                            a.id,
                            { action: 'activate', id: a.id },
                            `¿Cambiar a "${a.label}" sin reactivar la extracción? Se pausa "${active?.label ?? 'la actual'}".`,
                          )
                        }
                      >
                        Cambiar sin reactivar
                      </Button>
                    )}
                    {!a.isOriginal && !a.isActive && (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={locked}
                        onClick={() =>
                          send(
                            a.id,
                            { action: 'delete', id: a.id },
                            `¿Eliminar "${a.label}"? Se borran sus credenciales de forma permanente. El historial se conserva.`,
                          )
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

            {data.history.length > 0 && (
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
        </details>
      )}
    </div>
  )
}
