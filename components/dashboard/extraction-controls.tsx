'use client'

import { useState } from 'react'
import { Loader2, Pause } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError, apiFetchJson } from '@/lib/client-fetch'
import { RESULTS_LIMITS, type BudgetState } from '@/lib/apify-sync/control'

export interface ExtractionControlState {
  schedule: { nextRunAt: string | null; enabled: boolean; count: number; cron: string | null; intervalMinutes: number | null } | null
  control: {
    account: string
    accountReady: boolean
    budget: BudgetState
    defaultLimit: number | null
    usdPerPost: number
    maxRunCostUsd: number | null
    remainingUsd: number | null
    launchBlocked: string | null
    plannerEnabled: boolean
    runHour: number | null
    writable: boolean
  }
}

const selectClass = 'rounded-lg border border-border bg-background px-2 py-1 text-foreground'

/** Pausa, hora del plan diario y tamaño de las extracciones manuales. */
export function ExtractionControls({ control, onChanged }: Pick<ExtractionControlState, 'control'> & { onChanged: () => Promise<void> }) {
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null)

  async function send(body: Record<string, unknown>, question?: string) {
    if (question && !window.confirm(question)) return
    setBusy(true)
    setNotice(null)
    try {
      const res = await apiFetchJson<{ ok?: boolean; message?: string }>('/api/apify/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: 60_000,
      })
      setNotice({ ok: res.ok !== false, text: res.message ?? 'Listo' })
    } catch (err) {
      setNotice({ ok: false, text: err instanceof ApiError ? err.message : 'No se pudo completar la operación' })
    } finally {
      await onChanged()
      setBusy(false)
    }
  }

  const disabled = busy || !control.writable
  return (
    <div className="space-y-2 rounded-xl border border-border p-3 text-xs">
      {!control.accountReady && <p className="text-destructive">La cuenta activa no está lista: {control.account}.</p>}
      <div className="flex flex-wrap items-center gap-2">
        {control.plannerEnabled && (
          <Button
            variant="outline"
            size="sm"
            disabled={disabled}
            onClick={() => send({ action: 'pause' }, '¿Pausar la extracción diaria? No se borra nada y puedes reactivarla.')}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Pause className="size-3.5" />}
            Pausar extracción
          </Button>
        )}
        <label className="flex items-center gap-1.5 text-muted-foreground">
          Plan diario desde las
          <select
            className={selectClass}
            value={control.runHour ?? ''}
            disabled={disabled}
            onChange={(e) => send({ action: 'set_hour', hour: Number(e.target.value) })}
          >
            {control.runHour === null && <option value="">—</option>}
            {Array.from({ length: 24 }, (_, h) => (
              <option key={h} value={h}>
                {h}:00
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 text-muted-foreground">
          Extracción manual: hasta
          <select
            className={selectClass}
            value={control.defaultLimit ?? ''}
            disabled={disabled}
            onChange={(e) => send({ action: 'set_limit', limit: Number(e.target.value) })}
          >
            {control.defaultLimit === null && <option value="">—</option>}
            {[...new Set([...RESULTS_LIMITS, ...(control.defaultLimit === null ? [] : [control.defaultLimit])])]
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>
                  {n} por grupo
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
