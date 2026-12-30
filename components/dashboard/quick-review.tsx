'use client'

import { useState } from 'react'
import { Check, ExternalLink, Loader2, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatRelativeTime } from '@/lib/dates'
import { facebookPostUrl } from '@/lib/listing-trust'
import type { ReviewCard, Verdict } from '@/lib/publication/service'
import { normalizeWhatsapp } from '@/lib/whatsapp'
import { cn } from '@/lib/utils'

const CHOICES: Array<{ verdict: Verdict; label: string; icon: typeof Check; on: string }> = [
  { verdict: 'correcta', label: 'Correcta', icon: Check, on: 'border-emerald-600 bg-emerald-600 text-white' },
  { verdict: 'revisar', label: 'Revisar', icon: Search, on: 'border-amber-600 bg-amber-600 text-white' },
  { verdict: 'incorrecta', label: 'Incorrecta', icon: X, on: 'border-red-600 bg-red-600 text-white' },
]

function Card({ card, value, onChange }: { card: ReviewCard; value?: Verdict; onChange: (v: Verdict | undefined) => void }) {
  const [full, setFull] = useState(false)
  const facebook = facebookPostUrl(card.sourceUrl)
  return (
    <li className="overflow-hidden rounded-xl border border-border bg-background">
      {card.images.length > 0 ? (
        // Todas las fotos a la vista: una fecha vieja o un cartel solo se notan mirándolas.
        <div className="flex snap-x gap-1 overflow-x-auto" tabIndex={0} role="group" aria-label={`${card.images.length} foto(s) de ${card.title}`}>
          {card.images.map((src, i) => (
            <img key={src} src={src} alt={`Foto ${i + 1} de ${card.images.length}`} loading="lazy" className={cn('h-44 snap-start object-cover', card.images.length === 1 ? 'w-full' : 'w-4/5 shrink-0')} />
          ))}
        </div>
      ) : (
        <p className="bg-muted py-6 text-center text-xs text-muted-foreground">Sin fotos</p>
      )}
      <div className="space-y-2 p-3">
        <div>
          <p className="text-base font-bold text-foreground">{card.price != null ? `$${card.price.toLocaleString('es-MX')} al mes` : 'Sin precio'}</p>
          <p className="text-sm font-semibold text-foreground">{card.title}</p>
          <p className="text-xs text-muted-foreground">
            {card.zone || 'Sin ubicación'} · {card.images.length} foto(s) · {card.postedAt ? formatRelativeTime(card.postedAt) : 'Sin fecha'} · {normalizeWhatsapp(card.whatsapp ?? '') ? 'WhatsApp' : facebook ? 'Contacto por Facebook' : 'Sin contacto'}
          </p>
        </div>
        {card.description && (
          <button type="button" onClick={() => setFull((v) => !v)} aria-expanded={full} className="block w-full text-left text-xs text-foreground/80">
            <span className={cn('whitespace-pre-line', full ? 'block' : 'line-clamp-2')}>{card.description}</span>
            <span className="font-medium text-primary">{full ? 'Ver menos' : 'Ver todo'}</span>
          </button>
        )}
        {facebook && (
          <a href={facebook} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline">
            <ExternalLink className="size-3.5" />
            Ver original
          </a>
        )}
        <div className="grid grid-cols-3 gap-2" role="group" aria-label={`Evaluar ${card.title}`}>
          {CHOICES.map(({ verdict, label, icon: Icon, on }) => (
            <button key={verdict} type="button" aria-pressed={value === verdict} onClick={() => onChange(value === verdict ? undefined : verdict)}
              className={cn('flex min-h-11 items-center justify-center gap-1 rounded-lg border text-xs font-semibold transition-colors', value === verdict ? on : 'border-border text-foreground hover:bg-muted')}>
              <Icon className="size-4" />
              {label}
            </button>
          ))}
        </div>
      </div>
    </li>
  )
}

/** Evaluar varias de una vez desde el celular. Solo opina: no publica ni descarta. */
export function QuickReview({ cards, unevaluated, onSave }: {
  cards: ReviewCard[]
  unevaluated: number
  onSave: (rows: Array<{ property_id: string; verdict: Verdict; fingerprint: string }>, batch: string) => Promise<boolean>
}) {
  const [verdicts, setVerdicts] = useState<Record<string, Verdict | undefined>>({})
  const [batch, setBatch] = useState(() => crypto.randomUUID())
  const [saving, setSaving] = useState(false)
  const rows = cards.flatMap((c) => { const verdict = verdicts[c.id]; return verdict ? [{ property_id: c.id, verdict, fingerprint: c.fingerprint }] : [] })

  async function save() {
    setSaving(true)
    // El lote cambia solo si se guardó: reintentar tras un corte no duplica nada.
    if (await onSave(rows, batch)) { setVerdicts({}); setBatch(crypto.randomUUID()) }
    setSaving(false)
  }

  if (cards.length === 0) return <p className="text-sm text-muted-foreground">No hay propiedades por evaluar.</p>
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        ¿La publicarías tal como está? <strong>Correcta</strong>: sí. <strong>Revisar</strong>: le falta algo o hay dudas. <strong>Incorrecta</strong>: no debe publicarse. Esto no publica ni descarta nada; al guardar verás en cuántas coincidió el sistema.
      </p>
      <ul className="grid gap-3 sm:grid-cols-2">
        {cards.map((c) => <Card key={`${c.id}:${c.fingerprint}`} card={c} value={verdicts[c.id]} onChange={(v) => setVerdicts((s) => ({ ...s, [c.id]: v }))} />)}
      </ul>
      <div className="sticky bottom-2 z-10">
        <Button className="w-full gap-1.5 shadow-lg" disabled={saving || rows.length === 0} onClick={save}>
          {saving && <Loader2 className="size-4 animate-spin" />}
          {rows.length === 0 ? 'Evalúa al menos una' : `Guardar ${rows.length} ${rows.length === 1 ? 'evaluación' : 'evaluaciones'}`}
        </Button>
      </div>
      {unevaluated > cards.length && <p className="text-center text-xs text-muted-foreground">Al guardar aparecen más: quedan {unevaluated} por evaluar.</p>}
    </div>
  )
}
