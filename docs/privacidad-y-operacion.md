# Privacidad, autorización y operación comercial

> Documento técnico de apoyo. **No es asesoría legal**: antes de operar comercialmente, valídalo con un abogado en protección de datos.

## 1. Autorización para extraer datos de Facebook

- Los Términos de Meta (sección 3.2.3) prohíben acceder o recolectar datos de sus productos por medios automatizados sin permiso previo, aunque se haga con la sesión iniciada. Para desarrolladores, Meta establece que sus APIs de Plataforma son el único medio permitido de acceso programático, salvo permiso previo por escrito. Fuente: [Meta — Automated Data Collection](https://developers.facebook.com/documentation/development/terms-and-policies/automated-data-collection).
- Hay un antecedente judicial en EE. UU. (Meta v. Bright Data, 2024): el tribunal concluyó que extraer datos públicos **sin sesión** no constituía "uso" de Facebook bajo sus términos. Es un caso específico y no elimina el riesgo de bloqueo de cuentas o de acciones de Meta.
- **Riesgo operativo**: Meta puede bloquear el scraping o cambiar el sitio sin aviso. El sistema ya tolera corridas fallidas sin avanzar el checkpoint, pero el negocio no debería depender de una sola fuente.
- **Recomendaciones**:
  1. Pedir autorización por escrito a los administradores de cada grupo y conservar esa evidencia.
  2. Ofrecer un canal propio de publicación (el formulario de Renta Segura) para reducir la dependencia.
  3. Extraer solo grupos públicos, como exige el actor de Apify.

## 2. Ley de protección de datos (México)

- La nueva **LFPDPPP** se publicó en el DOF el 20-mar-2025 y entró en vigor el 21-mar-2025. Las funciones del INAI en esta materia pasaron a la **Secretaría Anticorrupción y Buen Gobierno**.
- Datos personales que trata el sistema:
  - nombre del autor (en `demands.name` y en el contenido crudo);
  - teléfono / WhatsApp;
  - texto e imágenes del anuncio;
  - URL de la publicación;
  - ID de usuario de Facebook (en el contenido crudo).
- Requisitos mínimos a cubrir:
  - **Aviso de privacidad** publicado y accesible, con al menos: identidad y domicilio del responsable, finalidades, datos tratados, transferencias y los medios para ejercer los derechos ARCO. **Hallazgo:** el enlace "Aviso de Privacidad" del pie de página apunta a `#privacidad` y no existe ese contenido.
  - **Derechos ARCO** (acceso, rectificación, cancelación y oposición): un canal (por ejemplo, un correo) y un procedimiento para atender solicitudes, incluida la eliminación de un anuncio importado a petición del autor.
  - **Base de licitud / consentimiento**: los datos vienen de publicaciones de terceros. Hay que evaluar con un abogado si aplica alguna excepción al consentimiento o si se requiere contactar al titular antes de publicar.
  - **Minimización y retención**: conservar solo lo necesario y por el tiempo necesario (ver la sección 3).

## 3. Política de retención propuesta

| Dato | Dónde | Retención propuesta |
|---|---|---|
| Contenido crudo del post (texto, nombre, teléfono, ID de usuario, URLs de fotos) | `fb_scraped_posts.raw`, `author_id` | **90 días** después de resolverse. Luego se purga. |
| Identificadores de deduplicación (`dedup_key`, `fb_post_id`, URL canónica, huella hash, `content_hash`, grupo, fechas, vínculo al anuncio) | `fb_scraped_posts` | Se conservan: no contienen datos legibles. La huella es un SHA-256 de autor+texto normalizado. |
| Anuncios importados **no aprobados** | `properties`/`demands` con `needs_review = true` | Propuesta: eliminar a los 60 días sin revisión. *No implementado; requiere decisión.* |
| Anuncios publicados | `properties`/`demands` | Mientras estén vigentes; eliminar a petición del titular (ARCO). |
| Historial de corridas | `apify_sync_runs` | 12 meses. No contiene datos personales, solo conteos y mensajes de error. |

**Implementado:** la función `public.purge_fb_scraped_posts_raw(p_older_than_days)`.
- Vacía `raw`, `author_id` y `last_error` de los posts ya resueltos con más de N días, y conserva los identificadores. Así la deduplicación sigue funcionando y un post purgado que vuelva a aparecer **no** se manda otra vez a Gemini (verificado en pruebas).
- Exige N ≥ 7.
- No toca los casos de la bandeja «Descartadas por revisar» hasta 2 × N días. Las fotos rescatadas se borran al resolver el caso.
- Solo `service_role` puede ejecutarla. **No está programada**: activarla requiere decisión del propietario, por ejemplo con pg_cron en Supabase o una llamada mensual:
  ```sql
  select public.purge_fb_scraped_posts_raw(90);
  ```

## 4. Alojamiento y uso comercial

| Servicio | Plan actual (verificado) | Compatibilidad con uso comercial |
|---|---|---|
| Vercel | Hobby | **No compatible.** El plan Hobby se limita a uso personal no comercial; el uso comercial requiere Pro o Enterprise ([Vercel — Fair Use Guidelines](https://vercel.com/docs/limits/fair-use-guidelines)). |
| Supabase (integración de Vercel Marketplace `supabase-aero-park`) | Free | Revisar los términos y límites de Supabase para producción: 500 MB de base de datos y 1 GB de almacenamiento en este plan. |
| Apify | Según cuenta | La ficha del actor indica cobro por resultado. Verificar la tarifa del plan contratado (`APIFY_PRICE_PER_1000_RESULTS` alimenta la estimación del panel). |

Además:
- Las URLs generadas de Vercel (previews y despliegues) están protegidas con Vercel Authentication. El dominio de producción `renta-segura.vercel.app` es público.
- El repositorio de GitHub es **público**: el código, el esquema y las políticas RLS se pueden leer desde fuera. Se recomienda hacerlo privado.
