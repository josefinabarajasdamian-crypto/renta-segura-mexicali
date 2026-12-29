'use client'

import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, Loader2, ShieldCheck, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { apiFetchJson } from '@/lib/client-fetch'
import type { Score } from '@/lib/publication/accuracy'
import { REASONS } from '@/lib/publication/quality'
import type { PublicationReview as Review, ReviewItem } from '@/lib/publication/service'
import { cn } from '@/lib/utils'

const post = <T,>(body: Record<string, unknown>) =>
  apiFetchJson<T>('/api/publication', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

function Item({ item }: { item: ReviewItem }) {
  return (
    <details className="rounded-xl border border-border p-3">
      <summary className="flex cursor-pointer list-none items-start gap-3">
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-foreground">{item.title}</span>
          <span className="block text-xs text-muted-foreground">
            {item.price != null ? `$${item.price.toLocaleString('es-MX')}` : 'Sin precio'} · {item.zone || 'Sin ubicación'}
          </span>
          {item.reasons.length > 0 && <span className="mt-1 block text-xs text-amber-800 dark:text-amber-300">{item.reasons.map((r) => REASONS[r]).join(' · ')}</span>}
        </span>
        <span className="shrink-0 text-sm font-bold tabular-nums text-foreground">{item.score}/100</span>
      </summary>
      <ul className="mt-2 space-y-1 border-t border-border pt-2 text-xs text-muted-foreground">
        {item.checks.map((c) => (
          <li key={c.name} className="flex justify-between gap-3">
            <span>{c.name}: {c.detail}</span>
            <span className="tabular-nums">{c.points}/{c.max}</span>
          </li>
        ))}
        {item.twinTitle && <li>Se parece a: {item.twinTitle}</li>}
      </ul>
    </details>
  )
}

function accuracyLine(label: string, s: Score) {
  if (s.compared === 0) return `${label}: sin decisiones que comparar.`
  const measured = s.precision === null ? 'ninguna estaba recomendada' : `acertó ${s.right} de ${s.right + s.wrong} recomendadas (${Math.round(s.precision * 100)}%)`
  return `${label}: ${measured}${s.missed > 0 ? `; aprobaste ${s.missed} que mandaba a revisión` : ''}.`
}

/** Qué publicaría el sistema por sí solo. No publica: la decisión sigue siendo del operador. */
export function PublicationReview({ pending, onNotify }: { pending: number; onNotify: (message: string) => void }) {
  const [data, setData] = useState<Review | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  // Al abrir la página, para que la recomendación quede anotada antes de cada decisión, y
  // al cambiar los pendientes (con pausa: publicar varias cambia el número muchas veces).
  const load = useCallback(() => post<Review>({ action: 'evaluar' }).then(setData).catch(() => setData(null)), [])
  useEffect(() => {
    const timer = setTimeout(() => void load(), 800)
    return () => clearTimeout(timer)
  }, [load, pending])

  async function act(key: string, body: Record<string, unknown>, done: string) {
    setBusy(key)
    try {
      await post(body)
      onNotify(done)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'No se pudo completar')
    } finally {
      await load()
      setBusy(null)
    }
  }

  if (!data) return null
  const { enabled, blocker } = data.automatic

  return (
    <section className="mb-6 rounded-2xl border border-border bg-card">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <ShieldCheck className="size-4 text-primary" />
        <span className="flex-1 text-sm font-semibold text-foreground">
          Publicación automática ({enabled ? 'encendida' : 'simulación'}): {data.ready.length} lista(s), {data.exceptions.length} por revisar
        </span>
        <ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="space-y-4 border-t border-border px-4 py-4">
          {!enabled && <p className="text-xs text-muted-foreground">Esto es lo que el sistema publicaría por sí solo. No publica nada: apruébalas abajo, como siempre.</p>}

          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Listas para publicar ({data.ready.length})</h3>
            {data.ready.length === 0 && <p className="text-sm text-muted-foreground">Ninguna cumple todo por ahora.</p>}
            {data.ready.map((i) => <Item key={i.id} item={i} />)}
          </div>

          {data.exceptions.length > 0 && (
            <details>
              <summary className="cursor-pointer text-xs font-semibold uppercase tracking-wide text-muted-foreground">Requieren revisión ({data.exceptions.length})</summary>
              <div className="mt-2 space-y-2">{data.exceptions.map((i) => <Item key={i.id} item={i} />)}</div>
            </details>
          )}

          {data.published.length > 0 && (
            <div className="space-y-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Publicadas por el sistema ({data.published.length})</h3>
              {data.published.map((p) => (
                <div key={p.id} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm text-foreground">{p.title}</span>
                  <Button size="sm" variant="outline" className="gap-1.5" disabled={busy !== null} onClick={() => act(p.id, { action: 'revertir', id: p.id }, 'Retirada del sitio; volvió a pendientes')}>
                    {busy === p.id ? <Loader2 className="size-3.5 animate-spin" /> : <Undo2 className="size-3.5" />}
                    Revertir
                  </Button>
                </div>
              ))}
            </div>
          )}

          <div className="space-y-1 text-xs text-muted-foreground">
            <h3 className="font-semibold uppercase tracking-wide">Precisión frente a tus decisiones</h3>
            <p>{accuracyLine('Una por una', data.accuracy.individual)}</p>
            <p>{accuracyLine('En bloque', data.accuracy.bulk)}</p>
            {!data.accuracy.enough && <p>Muestra insuficiente: hacen falta al menos 30 recomendadas y decididas una por una.</p>}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" disabled={busy !== null || (!enabled && blocker !== null)}
              onClick={() => {
                if (!enabled && !window.confirm('Las propiedades listas se publicarán solas, sin que las veas antes. ¿Encender?')) return
                void act('auto', { action: 'automatica', enabled: !enabled }, enabled ? 'Publicación automática apagada' : 'Publicación automática encendida')
              }}>
              {enabled ? 'Apagar publicación automática' : 'Encender publicación automática'}
            </Button>
            {!enabled && blocker && <span className="text-xs text-muted-foreground">{blocker}.</span>}
          </div>
        </div>
      )}
    </section>
  )
}
