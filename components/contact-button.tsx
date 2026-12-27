import { ExternalLink } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { WhatsAppCta } from '@/components/whatsapp-cta'
import { whatsappLink } from '@/lib/whatsapp'
import { facebookPostUrl } from '@/lib/listing-trust'
import type { Property } from '@/lib/store'

// Contacto real del anuncio: WhatsApp si hay un número válido; si no, la
// publicación original de Facebook; si tampoco, lo dice en vez de abrir un chat vacío.
export function ContactButton({
  property,
  label = 'Contactar por WhatsApp',
  facebookLabel = 'Ver anuncio en Facebook',
  showPreview = false,
}: {
  property: Pick<Property, 'title' | 'whatsapp' | 'sourceUrl'>
  label?: string
  facebookLabel?: string
  showPreview?: boolean
}) {
  const message = `Hola, vi tu propiedad "${property.title}" en Renta Segura Mexicali y me interesa. ¿Sigue disponible?`
  const whatsapp = whatsappLink(property.whatsapp, message)
  if (whatsapp) return <WhatsAppCta href={whatsapp} message={message} label={label} showPreview={showPreview} />

  const facebook = facebookPostUrl(property.sourceUrl)
  if (facebook) {
    return (
      <Button
        size="lg"
        variant="outline"
        className="h-12 w-full gap-2 text-base font-semibold"
        nativeButton={false}
        render={<a href={facebook} target="_blank" rel="noopener noreferrer" />}
      >
        <ExternalLink className="size-4" />
        {facebookLabel}
      </Button>
    )
  }
  return (
    <p className="rounded-xl bg-muted px-3 py-3 text-center text-xs font-medium text-muted-foreground">
      Este anuncio no tiene un contacto disponible.
    </p>
  )
}
