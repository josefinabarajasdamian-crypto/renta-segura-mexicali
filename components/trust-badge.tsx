import { BadgeCheck, Info } from 'lucide-react'
import type { ListingTrust } from '@/lib/listing-trust'
import { cn } from '@/lib/utils'

const LABELS: Record<ListingTrust, string> = {
  verificado: 'Dueño verificado',
  facebook: 'Publicado en Facebook',
  'sin-verificar': 'Sin verificar',
}

export function TrustBadge({ trust, className }: { trust: ListingTrust; className?: string }) {
  const verified = trust === 'verificado'
  const Icon = verified ? BadgeCheck : Info
  return (
    <span
      className={cn(
        'inline-flex w-fit items-center gap-1 rounded-full px-2.5 py-1 text-xs font-semibold shadow-sm',
        verified ? 'bg-accent text-accent-foreground' : 'border border-border bg-background text-foreground',
        className,
      )}
    >
      <Icon className="size-3.5" />
      {LABELS[trust]}
    </span>
  )
}
