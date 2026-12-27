import { CircleCheck, EyeOff, Handshake, KeyRound } from 'lucide-react'
import type { Property } from '@/lib/store'
import { hiddenReason } from '@/lib/listing-expiry'

// Solo cifras reales de las propiedades del usuario.
export function StatCards({ properties }: { properties: Property[] }) {
  const reasons = properties.map((p) => hiddenReason(p))
  const visible = reasons.filter((r) => r === null).length
  const stats = [
    { label: 'Visibles', value: visible, icon: CircleCheck, hint: 'Aparecen en el directorio' },
    { label: 'En trato', value: properties.filter((p) => p.status === 'En Trato').length, icon: Handshake, hint: 'Marcadas por ti' },
    { label: 'Rentadas', value: reasons.filter((r) => r === 'rentada').length, icon: KeyRound, hint: 'Ya no se muestran' },
    { label: 'Vencidas', value: reasons.filter((r) => r === 'vencida').length, icon: EyeOff, hint: 'Renuévalas para mostrarlas' },
  ]

  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
      {stats.map((stat) => {
        const Icon = stat.icon
        return (
          <div
            key={stat.label}
            className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-sm transition-shadow hover:shadow-md"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-muted-foreground">{stat.label}</span>
              <span className="flex size-8 items-center justify-center rounded-lg bg-primary/10 text-primary">
                <Icon className="size-4" />
              </span>
            </div>
            <div className="flex items-baseline gap-1">
              <span className="font-display text-2xl font-extrabold tracking-tight text-foreground">
                {stat.value}
              </span>
            </div>
            <span className="text-[0.7rem] text-muted-foreground">{stat.hint}</span>
          </div>
        )
      })}
    </div>
  )
}
