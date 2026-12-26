'use client'

import { useState } from 'react'
import { Loader2, Pause, Play } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, apiFetchJson } from '@/lib/client-fetch'
import { INTERVAL_HOURS, isIntervalHours, type BudgetState } from '@/lib/apify-sync/control'

export interface ExtractionControlState {
  schedule: {
    nextRunAt: string | null
    enabled: boolean
    count: number
    cron: string | null
    intervalMinutes: number | null
  } | null
  control: {
    profile: 'principal' | 'alterna' | null
    profileReady: boolean
    budget: BudgetState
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
  avgPerRunUsd,
  onChanged,
}: ExtractionControlState & { avgPerRunUsd: number | null; onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  async function send(body: { action: 'pause' | 'resume' | 'set_interval'; hours?: number }, question: string) {
    if (!window.confirm(question)) return
    setBusy(true)
    setNotice(null)
    try {
      const res = await apiFetchJson<{ message?: string }>('/api/apify/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: 30_000,
      })
      setNotice({ ok: true, text: res.message ?? 'Listo' })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : 'No se pudo completar la operación' })
    } finally {
      // También tras un error: el cambio pudo quedar a medias.
      await onChanged()
      setBusy(false)
    }
  }

  const hours = schedule?.intervalMinutes ? schedule.intervalMinutes / 60 : null
  const disabled = busy || !control.writable || !schedule || schedule.count === 0

  return (
    <div className="space-y-2 rounded-xl border border-border p-3 text-xs">
      <p className="text-muted-foreground">
        <span className="font-medium text-foreground">Cuenta de Apify:</span> {control.profile ?? 'inválida'}
        {control.profileReady ? '' : ' (no lista)'} · <span className="font-medium text-foreground">Consumo del ciclo:</span>{' '}
        {budgetText(control.budget)}
      </p>
      {control.launchBlocked && <p className="text-destructive">{control.launchBlocked}</p>}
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
                cada {h} h{avgPerRunUsd === null ? '' : ` (desde $${((avgPerRunUsd * 720) / h).toFixed(2)}/mes)`}
              </option>
            ))}
          </select>
        </label>
      </div>
      {!control.writable && control.profileReady && (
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
