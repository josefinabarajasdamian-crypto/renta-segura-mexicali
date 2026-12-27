import { Wallet, MapPin, Users, UserRound, ExternalLink } from 'lucide-react'
import type { Demand } from '@/lib/store'
import { budgetLabel, facebookPostUrl } from '@/lib/listing-trust'
import { formatPublished } from '@/lib/dates'

function initials(name: string) {
  return name
    .split(' ')
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

export function DemandCard({ demand }: { demand: Demand }) {
  const budget = budgetLabel(demand.budget)
  const facebookUrl = facebookPostUrl(demand.sourceUrl)

  return (
    <article className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-sm transition-all duration-300 hover:border-primary/30 hover:shadow-md">
      <div className="flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-sm font-bold text-primary">
          {demand.anonymous ? <UserRound className="size-5" /> : initials(demand.name)}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">{demand.name}</p>
          <p className="text-xs text-muted-foreground">{formatPublished(demand)}</p>
        </div>
      </div>

      <p className="text-pretty text-sm leading-relaxed text-foreground/90">{demand.message}</p>

      <div className="flex flex-wrap gap-1.5">
        {budget && (
        <span className="inline-flex items-center gap-1 rounded-full bg-accent/10 px-2.5 py-0.5 text-[0.7rem] font-medium text-accent">
          <Wallet className="size-3" />
          Presupuesto: {budget}
        </span>
        )}
        <span className="inline-flex items-center gap-1 rounded-full bg-primary/5 px-2.5 py-0.5 text-[0.7rem] font-medium text-primary">
          <MapPin className="size-3" />
          Zona: {demand.zone}
        </span>
        {/* En los importados el número de inquilinos no se conoce (se guarda "1" por defecto). */}
        {!demand.source && (
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-0.5 text-[0.7rem] font-medium text-muted-foreground">
          <Users className="size-3" />
          Inquilinos: {demand.tenants}
        </span>
        )}
      </div>

      {facebookUrl && (
        <a
          href={facebookUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-1 inline-flex w-fit items-center gap-1.5 text-xs font-semibold text-primary hover:underline"
        >
          <ExternalLink className="size-3.5" />
          Responder en Facebook
        </a>
      )}
    </article>
  )
}
