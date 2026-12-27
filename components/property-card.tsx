import Link from 'next/link'
import { BadgeCheck, MapPin, ChevronRight } from 'lucide-react'
import { ContactButton } from '@/components/contact-button'
import { TrustBadge } from '@/components/trust-badge'
import { listingTrust, realImages } from '@/lib/listing-trust'
import type { Property } from '@/lib/store'
import type { PublicProfile } from '@/lib/auth'
import { formatPublished } from '@/lib/dates'

function ownerInitials(name: string) {
  return name
    .split(' ')
    .map((w) => w[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase()
}

export function PropertyCard({ property, owner }: { property: Property; owner?: PublicProfile }) {
  const images = realImages(property.images)

  return (
    <article className="group flex flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-sm transition-all duration-300 hover:-translate-y-1 hover:shadow-xl hover:shadow-primary/10">
      <Link
        href={`/propiedad/${property.id}`}
        className="relative block aspect-[4/3] overflow-hidden"
        aria-label={`Ver detalles de ${property.title}`}
      >
        <img
          src={images[0] || '/placeholder.svg'}
          alt={property.title}
          className="size-full object-cover transition-transform duration-500 group-hover:scale-105"
        />
        {images.length > 1 && (
          <span className="absolute right-3 top-3 rounded-full bg-background/85 px-2 py-0.5 text-[0.7rem] font-semibold text-foreground shadow-sm backdrop-blur">
            +{images.length - 1} fotos
          </span>
        )}
        <TrustBadge trust={listingTrust(property, owner)} className="absolute left-3 top-3" />
      </Link>

      <div className="flex flex-1 flex-col gap-3 p-4">
        <div>
          <p className="font-display text-xl font-extrabold tracking-tight text-foreground">
            {property.price != null ? (
              <>
                {'$'}
                {property.price.toLocaleString('es-MX')}
                <span className="text-sm font-medium text-muted-foreground"> MXN / mes</span>
              </>
            ) : (
              'Precio a consultar'
            )}
          </p>
          <h3 className="mt-1 text-pretty text-sm font-semibold leading-snug text-foreground">
            <Link
              href={`/propiedad/${property.id}`}
              className="transition-colors hover:text-primary"
            >
              {property.title}
            </Link>
          </h3>
          <p className="mt-1 inline-flex items-center gap-1 text-xs text-muted-foreground">
            <MapPin className="size-3.5" />
            {property.location}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">Publicado: {formatPublished(property)}</p>
        </div>

        {owner?.fullName && (
          <Link
            href={`/perfil/${owner.id}`}
            className="group/owner -mx-1 flex items-center gap-2 rounded-lg px-1 py-1 transition-colors hover:bg-muted"
          >
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[0.65rem] font-bold text-primary">
              {ownerInitials(owner.fullName)}
            </span>
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
              {owner.fullName}
            </span>
            {owner.isVerified && <BadgeCheck className="size-3.5 shrink-0 text-accent" />}
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform group-hover/owner:translate-x-0.5" />
          </Link>
        )}

        <div className="flex flex-wrap gap-1.5">
          {property.tags.map((tag) => (
            <span
              key={tag}
              className="rounded-full border border-primary/15 bg-primary/5 px-2.5 py-0.5 text-[0.7rem] font-medium text-primary"
            >
              {tag}
            </span>
          ))}
        </div>

        <div className="mt-auto">
          <ContactButton property={property} />
        </div>
      </div>
    </article>
  )
}
