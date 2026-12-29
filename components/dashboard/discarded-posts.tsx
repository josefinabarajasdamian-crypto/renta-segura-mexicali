'use client'

import { useCallback, useEffect, useState } from 'react'
import { ArchiveRestore, ChevronDown, ExternalLink, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { apiFetchJson } from '@/lib/client-fetch'
import { formatRelativeTime } from '@/lib/dates'
import { cn } from '@/lib/utils'

interface TrayItem {
  id: string
  reason: string
  detail: string | null
  title: string | null
  text: string
  price: number | null
  image: string | null
  url: string | null
  posted_at: string | null
}
interface Payload { recoverable: { total: number; likely: number; batch: number }; total: number; tray: TrayItem[] }

const REASON: Record<string, string> = {
  descarte_dudoso: 'La IA la descartó, pero parece una renta',
  republicada: 'Se volvió a publicar un anuncio tuyo que ya venció',
  error: 'No se pudo clasificar',
}

/** Publicaciones pagadas que no llegaron a borrador y que nadie ha descartado a propósito. */
export function DiscardedPosts({ onNotify, onQueued }: { onNotify: (message: string) => void; onQueued: () => Promise<void> }) {
  const [data, setData] = useState<Payload | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(() => apiFetchJson<Payload>('/api/apify/reclassify').then(setData).catch(() => setData(null)), [])
  useEffect(() => { void load() }, [load])

  async function act(action: string, id?: string, done?: string) {
    setBusy(id ?? action)
    try {
      const res = await apiFetchJson<{ queued?: number }>('/api/apify/reclassify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, id }) })
      if (done) onNotify(done)
      if (res.queued) await onQueued()
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'No se pudo completar')
    } finally {
      setBusy(null)
      void load()
    }
  }

  if (!data || (data.total === 0 && data.recoverable.total === 0)) return null
  const count = data.total + data.recoverable.total

  return (
    <section className="mt-8 rounded-2xl border border-border bg-card">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-3 text-left">
        <ArchiveRestore className="size-4 text-primary" />
        <span className="flex-1 text-sm font-semibold text-foreground">Descartadas por revisar ({count})</span>
        <ChevronDown className={cn('size-4 text-muted-foreground transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="space-y-3 border-t border-border px-4 py-4">
          {data.recoverable.total > 0 && (
            <div className="flex flex-col gap-2 rounded-xl bg-muted/50 p-3 sm:flex-row sm:items-center">
              <p className="flex-1 text-xs text-muted-foreground">
                {data.recoverable.total} publicación(es) de los últimos 30 días se descartaron con reglas anteriores y podrían ser rentas. Volver a clasificarlas no gasta
                Apify; las recuperadas quedan como borrador, sin publicarse.
              </p>
              <Button size="sm" variant="outline" className="gap-1.5" disabled={busy !== null} onClick={() => act('recuperar_historial')}>
                {busy === 'recuperar_historial' && <Loader2 className="size-3.5 animate-spin" />}
                Volver a clasificar {data.recoverable.total > data.recoverable.batch ? data.recoverable.batch : ''}
              </Button>
            </div>
          )}
          {data.tray.map((p) => (
            <div key={p.id} className="flex flex-col gap-3 rounded-xl border border-border p-3 sm:flex-row">
              {p.image && <img src={p.image} alt="" className="h-28 w-full rounded-lg object-cover sm:size-20" />}
              <div className="min-w-0 flex-1 space-y-1">
                <p className="text-xs font-semibold text-amber-700 dark:text-amber-400">{REASON[p.reason] ?? 'Por revisar'}</p>
                <p className="text-sm font-semibold text-foreground">
                  {p.price != null && `$${p.price.toLocaleString('es-MX')} · `}
                  {p.title ?? 'Sin título'}
                </p>
                {p.text && <p className="line-clamp-3 text-xs text-muted-foreground">{p.text}</p>}
                {p.posted_at && <p className="text-xs text-muted-foreground">Publicada {formatRelativeTime(p.posted_at)}</p>}
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {p.reason === 'republicada' ? (
                    <Button size="sm" disabled={busy !== null} onClick={() => act('reactivar', p.id, 'Anuncio reactivado 30 días')}>Reactivar anuncio</Button>
                  ) : (
                    <Button size="sm" disabled={busy !== null} onClick={() => act('recuperar', p.id)}>
                      {busy === p.id && <Loader2 className="size-3.5 animate-spin" />}
                      Sí es una renta
                    </Button>
                  )}
                  <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => act('descartar', p.id, 'Descartada')}>Descartar</Button>
                  {p.url && (
                    <a href={p.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
                      <ExternalLink className="size-3.5" />
                      Ver original
                    </a>
                  )}
                </div>
              </div>
            </div>
          ))}
          {data.total > data.tray.length && <p className="text-xs text-muted-foreground">Se muestran las {data.tray.length} más recientes de {data.total}.</p>}
        </div>
      )}
    </section>
  )
}
