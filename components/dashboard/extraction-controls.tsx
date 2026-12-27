'use client'

import { useState } from 'react'
import { Loader2, Pause, Play, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, postWithBudgetConfirm } from '@/lib/client-fetch'
import {
  INTERVAL_HOURS,
  isIntervalHours,
  maxMonthlyCostUsd,
  RESULTS_LIMITS,
  type BudgetState,
  type TaskVolume,
} from '@/lib/apify-sync/control'

export interface ExtractionControlState {
  schedule: {
    nextRunAt: string | null
    enabled: boolean
    count: number
    cron: string | null
    intervalMinutes: number | null
  } | null
  control: {
    account: string
    accountReady: boolean
    budget: BudgetState
    volume: TaskVolume | null
    usdPerPost: number
    maxRunCostUsd: number | null
    remainingUsd: number | null
    budgetWarning: string | null
    launchBlocked: string | null
    writable: boolean
  }
}

function budgetText(b: BudgetState): string {
  const used = b.usage ? `$${b.usage.usedUsd.toFixed(2)}` : 'no disponible'
  const cap = b.status === 'invalido' ? 'tope inválido' : b.budgetUsd === null ? 'sin tope' : `tope $${b.budgetUsd}`
  const renews = b.usage?.cycleEnd ? ` · renueva ${new Date(b.usage.cycleEnd).toLocaleDateString('es-MX')}` : ''
  return `${used} · ${cap}${b.budgetUsd === null ? '' : b.autoPause ? ' con corte automático' : ' sin corte automático'}${renews}`
}

export function ExtractionControls({
  schedule,
  control,
  onChanged,
}: ExtractionControlState & { onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  async function send(body: { action: 'pause' | 'resume' | 'set_interval' | 'set_limit'; hours?: number; limit?: number }, question: string) {
    if (!window.confirm(question)) return
    setBusy(true)
    setNotice(null)
    try {
      const res = await postWithBudgetConfirm<{ message?: string }>('/api/apify/control', body, (w) => window.confirm(w), 30_000)
      setNotice({ ok: true, text: res ? (res.message ?? 'Listo') : 'Sin cambios.' })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : 'No se pudo completar la operación' })
    } finally {
      // También tras un error: el cambio pudo quedar a medias.
      await onChanged()
      setBusy(false)
    }
  }

  const hours = schedule?.intervalMinutes ? schedule.intervalMinutes / 60 : null
  const { volume, usdPerPost } = control
  const cost = (limit: number | null, minutes: number | null) => {
    const usd = volume && minutes ? maxMonthlyCostUsd({ ...volume, resultsLimit: limit }, minutes, usdPerPost) : null
    return usd === null ? '' : ` (hasta $${usd.toFixed(2)}/mes)`
  }
  const limit = volume?.resultsLimit ?? null
  const limits = [...new Set([...RESULTS_LIMITS, ...(limit === null ? [] : [limit])])].sort((a, b) => a - b)
  const disabled = busy || !control.writable || !schedule || schedule.count === 0

  return (
    <div className="space-y-2 rounded-xl border border-border p-3 text-xs">
      <p className="text-muted-foreground">
        <span className="font-medium text-foreground">Cuenta activa:</span> {control.account}
        {control.accountReady ? '' : ' (no lista)'} · <span className="font-medium text-foreground">Consumo del ciclo:</span>{' '}
        {budgetText(control.budget)}
      </p>
      {control.maxRunCostUsd !== null && (
        <p className="text-muted-foreground">
          <span className="font-medium text-foreground">Costo por corrida:</span> hasta ${control.maxRunCostUsd.toFixed(2)}
          {control.remainingUsd !== null && (
            <>
              {' '}
              · quedan ${control.remainingUsd.toFixed(2)}: alcanza para unas {Math.floor(control.remainingUsd / control.maxRunCostUsd)} corridas
            </>
          )}
        </p>
      )}
      {control.launchBlocked && <p className="text-destructive">{control.launchBlocked}</p>}
      {control.budgetWarning && (
        <p className="flex gap-1.5 rounded-lg bg-amber-500/10 px-3 py-2 text-amber-800 dark:text-amber-300">
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
          {control.budgetWarning}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {schedule?.enabled ? (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => send({ action: 'pause' }, '¿Pausar la extracción programada? No se borra nada y puedes reactivarla.')}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Pause className="size-3.5" />}
            Pausar extracción
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled || Boolean(control.launchBlocked)}
            onClick={() => send({ action: 'resume' }, '¿Reactivar la extracción programada? Volverá a consumir crédito de Apify.')}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
            Reactivar extracción
          </Button>
        )}
        <label className="flex items-center gap-1.5 text-muted-foreground">
          Frecuencia
          <select
            className="rounded-lg border border-border bg-background px-2 py-1 text-foreground"
            value={hours !== null && isIntervalHours(hours) ? hours : ''}
            disabled={disabled}
            onChange={(e) => {
              const next = Number(e.target.value)
              void send(
                { action: 'set_interval', hours: next },
                `¿Cambiar la frecuencia a cada ${next} h? También se ajusta la ventana de extracción. No activa ni pausa el Schedule.`,
              )
            }}
          >
            <option value="" disabled>
              {schedule?.cron || '—'}
            </option>
            {INTERVAL_HOURS.map((h) => (
              <option key={h} value={h}>
                cada {h} h{cost(limit, h * 60)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-muted-foreground">
          Publicaciones por grupo
          <select
            className="rounded-lg border border-border bg-background px-2 py-1 text-foreground"
            value={limit ?? ''}
            disabled={busy || !control.writable || !volume}
            onChange={(e) => {
              const next = Number(e.target.value)
              void send(
                { action: 'set_limit', limit: next },
                `¿Traer como máximo ${next} publicaciones por grupo en cada corrida? No activa ni pausa la extracción.`,
              )
            }}
          >
            <option value="" disabled>
              {volume ? 'sin definir' : '—'}
            </option>
            {limits.map((n) => (
              <option key={n} value={n}>
                {n}
                {cost(n, schedule?.intervalMinutes ?? null)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!control.writable && control.accountReady && (
        <p className="text-muted-foreground">Solo lectura en vistas previas: comparten la cuenta con producción.</p>
      )}
      {notice && (
        <p role="status" className={notice.ok ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'}>
          {notice.text}
        </p>
      )}
    </div>
  )
}
