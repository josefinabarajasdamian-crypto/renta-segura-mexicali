'use client'

import { useState } from 'react'
import { ChevronDown, ExternalLink, EyeOff, Loader2, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { renewProperty, useHiddenProperties, type HiddenProperty } from '@/lib/store'
import { formatPublished } from '@/lib/dates'
import { PUBLIC_LISTING_DAYS } from '@/lib/listing-expiry'

const PAGE = 20

const REASON_LABEL: Record<HiddenProperty['hiddenReason'], { text: string; style: string }> = {
  vencida: { text: `Vencida (más de ${PUBLIC_LISTING_DAYS} días)`, style: 'bg-amber-500/15 text-amber-700 dark:text-amber-400' },
  rentada: { text: 'Rentada', style: 'bg-muted text-muted-foreground' },
}

// Propiedades aprobadas que ya no se muestran en el directorio (rentadas o con más
// de 30 días). No se borran: aquí se reactivan una por una.
export function HiddenProperties({ onNotify }: { onNotify: (message: string) => void }) {
  const { properties, loading, error } = useHiddenProperties()
  const [open, setOpen] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)

  async function reactivate(p: HiddenProperty) {
    setBusyId(p.id)
    try {
      await renewProperty(p.id, { reactivate: p.hiddenReason === 'rentada' })
      onNotify(`Propiedad reactivada: vuelve a mostrarse ${PUBLIC_LISTING_DAYS} días`)
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'No se pudo reactivar')
    } finally {
      setBusyId(null)
    }
  }

  if (error || (!loading && properties.length === 0)) return null
  const visible = showAll ? properties : properties.slice(0, PAGE)

  return (
    <section className="mt-8 rounded-2xl border border-border bg-background">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-2 px-4 py-3 text-left"
        aria-expanded={open}
      >
        <EyeOff className="size-4 text-muted-foreground" />
        <span className="flex-1 font-display text-sm font-bold text-foreground">
          Ocultas del directorio ({loading ? '…' : properties.length})
        </span>
        <ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>

      {open && (
        <div className="flex flex-col gap-3 border-t border-border px-4 py-4">
          <p className="text-xs text-muted-foreground">
            Se ocultan solas las rentadas y las que superan {PUBLIC_LISTING_DAYS} días desde su publicación. No se borran:
            reactívalas aquí si siguen disponibles.
          </p>
          {visible.map((p) => {
            const reason = REASON_LABEL[p.hiddenReason]
            return (
              <div key={p.id} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3 sm:flex-row sm:items-center">
                <img src={p.images[0] || '/placeholder.svg'} alt={p.title} className="h-20 w-full rounded-lg object-cover sm:size-14" />
                <div className="min-w-0 flex-1">
                  <p className="text-pretty text-sm font-semibold leading-snug text-foreground">{p.title}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {p.price != null ? `$${p.price.toLocaleString('es-MX')} MXN` : 'Precio a consultar'} · {p.zone} · Publicada: {formatPublished(p)}
                  </p>
                  <span className={cn('mt-1 inline-flex rounded-full px-2 py-0.5 text-[0.7rem] font-semibold', reason.style)}>{reason.text}</span>
                </div>
                <div className="flex gap-2 sm:justify-end">
                  {p.sourceUrl && (
                    <a
                      href={p.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex h-8 items-center gap-1 rounded-lg border border-border px-2.5 text-xs font-medium text-foreground hover:bg-muted"
                    >
                      <ExternalLink className="size-3.5" />
                      Ver original
                    </a>
                  )}
                  <Button size="sm" className="gap-1.5" disabled={busyId !== null} onClick={() => reactivate(p)}>
                    {busyId === p.id ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                    Reactivar
                  </Button>
                </div>
              </div>
            )
          })}
          {!showAll && properties.length > PAGE && (
            <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>
              Mostrar las {properties.length - PAGE} restantes
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
