import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { petsPolicyFrom, toRoomCount } from './apify-sync/field-sanitizers'

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'
const PROPERTY_IMAGES_BUCKET = 'property-images'

export interface ApifyAttachment {
  id?: string
  thumbnail?: string
  photo_image?: { uri?: string }
  image?: { uri?: string }
}

export interface ApifyPost {
  text?: string
  attachments?: ApifyAttachment[]
  url?: string
  time?: string
  groupTitle?: string
  // El scraper de Facebook manda esto como objeto ({id, name, profilePic}),
  // no como texto simple.
  user?: string | { name?: string }
}

function getPostUserName(post: ApifyPost): string | null {
  if (!post.user) return null
  if (typeof post.user === 'string') return post.user
  return post.user.name || null
}

// Filtro determinista extra (además del "ignore" que decide Gemini) para
// no publicar solicitudes de venta en el Muro de Demandas.
const SALE_KEYWORDS = ['venta', 'terreno', 'traspaso', 'compro', 'remate']
const RENTAL_KEYWORDS = ['renta', 'rento', 'arriendo', 'alquiler', 'roomie', 'roomies']

function looksLikeSalePost(text: string | undefined): boolean {
  if (!text) return false
  const lower = text.toLowerCase()
  return SALE_KEYWORDS.some((keyword) => lower.includes(keyword))
}

// Filtro previo a Gemini: si el texto trae palabras de venta y ninguna de
// renta, no vale la pena gastar una llamada a la IA — casi seguro Gemini
// también lo hubiera marcado como "ignore". Si hay ambigüedad (menciona
// ambas, o no menciona ninguna) se deja pasar y que decida Gemini.
function looksLikeSaleOnlyPost(text: string | undefined): boolean {
  if (!text) return false
  const lower = text.toLowerCase()
  const hasSaleWord = SALE_KEYWORDS.some((keyword) => lower.includes(keyword))
  if (!hasSaleWord) return false
  const hasRentalWord = RENTAL_KEYWORDS.some((keyword) => lower.includes(keyword))
  return !hasRentalWord
}

// Nunca guardamos 0 como precio real: si la IA no detectó un precio
// confiable (o dio un número irrisorio), lo dejamos en null.
function cleanPropertyPrice(price: number | null): number | null {
  if (price == null || !Number.isFinite(price) || price < 1000) return null
  return price
}

// Las fotos vienen dentro de "attachments", en distinta forma según el post
// tenga una sola foto (photo_image.uri) o varias (image.uri, con un primer
// elemento "mediaset" que no es una foto en sí).
function extractAttachmentUrls(post: ApifyPost): string[] {
  if (!Array.isArray(post.attachments)) return []
  const urls: string[] = []
  for (const att of post.attachments) {
    const uri = att?.photo_image?.uri || att?.image?.uri || att?.thumbnail
    if (typeof uri === 'string' && !urls.includes(uri)) urls.push(uri)
  }
  return urls.slice(0, 6)
}

interface ParsedListing {
  ignore: boolean
  type: 'PROPERTY' | 'DEMAND'
  title: string | null
  price: number | null
  zone: string | null
  AC_type: string | null
  bedrooms: number | null
  bathrooms: number | null
  allowsPets: boolean | null
  phone: string | null
}

const EXTRACTION_PROMPT = `Analiza este texto (y la imagen adjunta, si se te proporciona una) de una publicación de Facebook sobre inmuebles en Mexicali, Baja California.

Determina si es una OFERTA de renta (alguien ofrece una propiedad en renta), una BÚSQUEDA (alguien busca dónde rentar), o si no tiene relación con arrendamiento (venta de propiedades, terrenos, locales comerciales, traspasos, u otro tema).

Responde ÚNICAMENTE con un objeto JSON estricto (sin markdown, sin texto extra) con esta estructura exacta:
{
  "ignore": boolean,
  "type": "PROPERTY" | "DEMAND",
  "title": string | null,
  "price": number | null,
  "zone": string | null,
  "AC_type": string | null,
  "bedrooms": number | null,
  "bathrooms": number | null,
  "allowsPets": boolean | null,
  "phone": string | null
}

Reglas:
- "ignore" debe ser true si la publicación es una VENTA de propiedad, terreno o local comercial (no arrendamiento), un traspaso, o no tiene relación con vivienda en renta ni con búsqueda de renta en Mexicali. En ese caso el resto de los campos pueden quedar en null/false.
- "type" es "PROPERTY" si alguien ofrece una propiedad en RENTA, "DEMAND" si alguien busca dónde rentar. Nunca uses "PROPERTY" para una publicación de venta (esa debe llevar "ignore": true).
- "price" es solo el número en pesos mexicanos, sin símbolos ni comas. Si el texto da un rango (ej. "6000 a 7000"), usa el valor más alto del rango.
- Si el precio no aparece claramente en el texto (por ejemplo dice "Inbox", "Precio por privado/inbox", o simplemente no lo menciona), responde "price": null — pero igual genera un "title" limpio y descriptivo con el resto de la información disponible.
- Si se te proporciona una imagen del volante/publicación y el precio no aparece en el texto, revisa si el precio está escrito en la imagen y úsalo.
- "zone" es la colonia o fraccionamiento de Mexicali mencionado.
- "AC_type" describe el equipo de clima mencionado (minisplit, aire central, etc.), o null si no se menciona.
- "allowsPets" es true si el texto dice que acepta mascotas, false solo si dice expresamente que NO las acepta, y null si no lo menciona.
- "phone" es el número de WhatsApp o celular visible en el texto, o null si no aparece.`

interface FetchedImage {
  buffer: Buffer
  mimeType: string
}

// Un fetch() sin límite puede quedarse colgado si Facebook o Gemini
// tardan — y como el "deadline" solo evita arrancar posts nuevos (uno ya
// en curso sigue corriendo hasta terminar), una sola llamada colgada
// puede arrastrar a toda la función más allá de los 60s de Vercel. Con
// esto, ninguna llamada individual puede tardar más de lo indicado.
async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function fetchImageBuffer(url: string): Promise<FetchedImage | null> {
  try {
    const res = await fetchWithTimeout(url, undefined, 8_000)
    if (!res.ok) return null
    const buffer = Buffer.from(await res.arrayBuffer())
    const mimeType = res.headers.get('content-type') || 'image/jpeg'
    return { buffer, mimeType }
  } catch {
    return null
  }
}

// Huella del volante en sí (no del texto ni del teléfono): dos anuncios
// con el mismo WhatsApp pueden ser propiedades distintas de verdad (un
// mismo agente/inmobiliaria maneja varios anuncios con un solo contacto),
// pero es extremadamente improbable que compartan literalmente la misma
// foto salvo que sea el mismo anuncio re-publicado.
function hashImage(image: FetchedImage): string {
  return createHash('sha256').update(image.buffer).digest('hex')
}

function randomStorageFileName(mimeType: string) {
  const ext = mimeType.split('/')[1]?.split('+')[0] || 'jpg'
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  return `apify-${id}.${ext}`
}

// Las URLs de Facebook (scontent-...fbcdn.net) traen tokens que expiran a
// los pocos días, así que re-subimos la foto a nuestro propio bucket para
// que la publicación no se quede con una imagen rota más adelante.
async function uploadImageToStorage(
  admin: SupabaseClient,
  image: FetchedImage,
): Promise<string | null> {
  const path = randomStorageFileName(image.mimeType)
  const { error } = await admin.storage
    .from(PROPERTY_IMAGES_BUCKET)
    .upload(path, image.buffer, { contentType: image.mimeType })
  if (error) return null
  const { data } = admin.storage.from(PROPERTY_IMAGES_BUCKET).getPublicUrl(path)
  return data.publicUrl
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// El tier gratis de Gemini permite solo 15 solicitudes por minuto (para
// gemini-3.5-flash-lite). Con 3 posts en paralelo, mandábamos ráfagas que
// agotaban esas 15 en unos segundos y pasábamos el resto del minuto
// reintentando en vano (los reintentos fallidos también parecen contar
// contra la misma cuota). En vez de reaccionar al 429, este "pacer"
// reparte las llamadas de antemano a un ritmo sostenible — así casi nunca
// se llega a topar con el límite.
const GEMINI_MIN_INTERVAL_MS = 4200 // ~14.3/min, con margen bajo el tope de 15

// Devuelve false (en vez de lanzar un error) cuando no alcanza el tiempo
// para su turno — no llegar a intentarlo no es lo mismo que fallar al
// intentarlo, y antes ambos casos se contaban igual como "error" en el
// resumen, inflando ese conteo con posts que ni siquiera llegaron a tocar
// Gemini.
function createGeminiPacer(deadlineMs?: number) {
  let nextSlot = 0
  return async function waitForSlot(): Promise<boolean> {
    const now = Date.now()
    const wait = Math.max(nextSlot - now, 0)
    if (deadlineMs && now + wait > deadlineMs) return false
    nextSlot = Math.max(nextSlot, now) + GEMINI_MIN_INTERVAL_MS
    if (wait > 0) await sleep(wait)
    return true
  }
}

// El tier gratis de Gemini permite solo 15 solicitudes por minuto (para
// gemini-3.5-flash-lite). Si de todos modos nos topamos con el límite
// (HTTP 429) — por ejemplo si el pacer y la ventana real de Google no
// coinciden exacto — esperamos el tiempo que la propia API sugiere y
// reintentamos, como respaldo.
async function parseWithGemini(
  post: ApifyPost,
  apiKey: string,
  firstImage: FetchedImage | null,
  deadlineMs?: number,
  attempt = 1,
  onRequest?: () => void,
): Promise<ParsedListing> {
  const parts: Array<{ text: string } | { inline_data: { mime_type: string; data: string } }> = [
    { text: `${EXTRACTION_PROMPT}\n\nTexto de la publicación:\n"""${post.text ?? ''}"""` },
  ]

  if (firstImage) {
    parts.push({
      inline_data: { mime_type: firstImage.mimeType, data: firstImage.buffer.toString('base64') },
    })
  }

  onRequest?.()
  // La clave va en el header, no en la URL: las URLs terminan en logs.
  const response = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          response_mime_type: 'application/json',
          temperature: 0.1,
          maxOutputTokens: 500,
        },
      }),
    },
    12_000,
  )

  const data = await response.json()

  if (!response.ok) {
    if (response.status === 429 && attempt <= 3) {
      const retryInfo = (data?.error?.details as Array<Record<string, unknown>> | undefined)?.find(
        (d) => typeof d?.retryDelay === 'string',
      )
      const retryDelaySeconds = retryInfo ? parseFloat(String(retryInfo.retryDelay)) : NaN
      const waitMs = (Number.isFinite(retryDelaySeconds) ? retryDelaySeconds : attempt * 5) * 1000
      // No esperamos más de lo que le queda de vida útil a la función: si
      // el retraso que pide Gemini nos sacaría del tiempo disponible, es
      // mejor fallar este post ahora (se reintenta en el siguiente clic)
      // que arrastrar a toda la tanda a un timeout de la función.
      if (deadlineMs && Date.now() + waitMs > deadlineMs) {
        throw new Error('Se alcanzó el límite de solicitudes de Gemini, se reintentará después')
      }
      await sleep(waitMs)
      return parseWithGemini(post, apiKey, firstImage, deadlineMs, attempt + 1, onRequest)
    }
    throw new Error(data?.error?.message || 'La API de Gemini rechazó la solicitud')
  }

  const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text
  if (!rawText) throw new Error('La IA no devolvió contenido para esta publicación')
  return JSON.parse(rawText) as ParsedListing
}

// Si se pasa deadlineMs, deja de arrancar posts nuevos una vez que se
// cumple (los que ya estaban en curso sí terminan) — así una función con
// límite de tiempo siempre alcanza a responder, en vez de quedar cortada a
// medias. Las posiciones que nunca se llegaron a intentar quedan
// "undefined" en el resultado.
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  deadlineMs?: number,
): Promise<Array<PromiseSettledResult<R> | undefined>> {
  const results: Array<PromiseSettledResult<R> | undefined> = new Array(items.length)
  let nextIndex = 0

  async function worker() {
    while (nextIndex < items.length) {
      if (deadlineMs && Date.now() >= deadlineMs) return
      const current = nextIndex++
      try {
        results[current] = { status: 'fulfilled', value: await fn(items[current]) }
      } catch (reason) {
        results[current] = { status: 'rejected', reason }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

export type PostOutcome =
  | { status: 'saved'; table: 'properties' | 'demands'; id: string | null }
  | { status: 'updated'; table: 'properties' | 'demands'; id: string }
  | { status: 'duplicate' | 'ignored' | 'deferred' | 'stale_target' }
  | { status: 'error'; error: string }

export type UpdateTarget = { table: 'properties' | 'demands'; id: string }

export interface ProcessResult {
  // Resultado por publicación (lo usa la cola incremental).
  outcomes: Map<ApifyPost, PostOutcome>
  geminiRequests: number
  saved: number
  duplicates: number
  ignored: number
  errors: string[]
  // Cuántos posts se llegaron a intentar de verdad (los demás quedaron
  // pendientes por el límite de tiempo, si se pasó deadlineMs).
  attempted: number
}

// Núcleo compartido: clasifica cada post con Gemini y lo guarda como
// propiedad/solicitud pendiente de revisión. Lo usan tanto el webhook de
// Apify (posts recién raspados) como la ruta de reprocesamiento (posts de
// un dataset que ya se había raspado antes, sin gastar cuota de scraping
// de nuevo).
export async function processApifyPosts(
  posts: ApifyPost[],
  importBatchId: string | null,
  admin: SupabaseClient,
  geminiKey: string,
  options: {
    deadlineMs?: number
    updateTargets?: Map<ApifyPost, UpdateTarget>
    // Lote (import_requests) por publicación; tiene prioridad sobre importBatchId.
    batchIds?: Map<ApifyPost, string>
    // Clave de la cola (fb_scraped_posts.dedup_key): hace idempotente el
    // guardado si el proceso muere entre guardar y confirmar la cola.
    sourceKeys?: Map<ApifyPost, string>
  } = {},
): Promise<ProcessResult> {
  const { deadlineMs, updateTargets, batchIds, sourceKeys } = options
  const alreadySaved = await findSavedBySourceKey(admin, [...(sourceKeys?.values() ?? [])])
  const batchFor = (post: ApifyPost) => batchIds?.get(post) ?? importBatchId
  const waitForGeminiSlot = createGeminiPacer(deadlineMs)
  const outcomes = new Map<ApifyPost, PostOutcome>()
  let geminiRequests = 0
  const countGeminiRequest = () => {
    geminiRequests++
  }

  // Si el mismo dataset trae el post repetido varias veces (pasa con
  // Apify), procesarlos todos en paralelo es una carrera: el chequeo de
  // duplicados por descripción corre ANTES de que cualquiera termine de
  // guardar, así que las copias no se ven entre sí y las tres pasan sin
  // problema hasta Gemini (gastando cuota) — el índice único de la base de
  // datos las atrapa después, pero ya fue tarde. Quedarnos con una sola
  // copia por texto exacto de entrada evita ese desperdicio.
  const seenTexts = new Set<string>()
  posts = posts.filter((post) => {
    if (!post.text) return true
    if (seenTexts.has(post.text)) {
      outcomes.set(post, { status: 'duplicate' })
      return false
    }
    seenTexts.add(post.text)
    return true
  })

  // La concurrencia es solo para las partes que no son Gemini (chequeo de
  // duplicados, bajar imágenes, subirlas a Storage) — el pacer de arriba
  // serializa las llamadas a Gemini entre los workers para no reventar el
  // límite de 15 solicitudes por minuto del tier gratis.
  const results = await mapWithConcurrency(
    posts,
    3,
    async (post): Promise<PostOutcome> => {
      const sourceKey = sourceKeys?.get(post)
      const saved = sourceKey ? alreadySaved.get(sourceKey) : undefined
      // Ya se había guardado en un intento interrumpido: se vincula sin Gemini.
      if (saved && !updateTargets?.has(post)) return { status: 'saved', table: saved.table, id: saved.id }

      const updateTarget = updateTargets?.get(post)
      if (updateTarget) return updateExistingFromPost(post, updateTarget, admin, geminiKey, waitForGeminiSlot, deadlineMs, countGeminiRequest)

      // Evita volver a importar el mismo post de Facebook si el scraper corre
      // otra vez sobre el mismo grupo (el texto del post es el identificador
      // más confiable que tenemos, ya que guardamos el texto tal cual en
      // description/message).
      if (post.text) {
        const [{ data: dupProperty }, { data: dupDemand }] = await Promise.all([
          admin.from('properties').select('id').eq('description', post.text).limit(1).maybeSingle(),
          admin.from('demands').select('id').eq('message', post.text).limit(1).maybeSingle(),
        ])
        if (dupProperty || dupDemand) return { status: 'duplicate' }
      }

      const attachmentUrls = extractAttachmentUrls(post)

      // Filtros deterministas antes de gastar una llamada a Gemini: sin
      // texto ni imagen no hay nada que extraer, y un post que solo habla
      // de venta (sin mencionar renta) casi seguro Gemini lo hubiera
      // marcado "ignore" de todos modos.
      if (!post.text && attachmentUrls.length === 0) return { status: 'ignored' }
      if (looksLikeSaleOnlyPost(post.text)) return { status: 'ignored' }

      const firstImage = attachmentUrls[0] ? await fetchImageBuffer(attachmentUrls[0]) : null

      const gotSlot = await waitForGeminiSlot()
      if (!gotSlot) return { status: 'deferred' }
      const parsed = await parseWithGemini(post, geminiKey, firstImage, deadlineMs, 1, countGeminiRequest)

      // Ventas, terrenos, traspasos, etc. — no es lo que este directorio
      // publica, así que ni siquiera se guarda como borrador.
      if (parsed.ignore) return { status: 'ignored' }

      if (parsed.type === 'DEMAND') {
        if (looksLikeSalePost(post.text)) return { status: 'ignored' }

        const userName = getPostUserName(post)
        const { data: inserted, error } = await admin.from('demands').insert({
          name: userName || 'Usuario de Facebook',
          anonymous: !userName,
          message: post.text || '',
          budget: parsed.price != null ? String(parsed.price) : null,
          zone: parsed.zone || 'Mexicali',
          tenants: '1',
          source: 'apify_facebook',
          needs_review: true,
          source_url: post.url || null,
          posted_at: post.time || null,
          source_group: post.groupTitle || null,
          import_batch_id: batchFor(post),
          source_post_key: sourceKey ?? null,
        }).select('id').maybeSingle()
        // 23505 = unique_violation: o bien este mismo post ya se guardó
        // (source_post_key, reintento concurrente) o es un texto idéntico.
        if (error) {
          if (error.code === '23505') return resolveConflict(admin, 'demands', sourceKey)
          throw error
        }
        return { status: 'saved', table: 'demands', id: (inserted?.id as string | undefined) ?? null }
      } else {
        // Re-sube las fotos a nuestro propio bucket en vez de guardar los
        // links de Facebook (esos expiran a los pocos días).
        const fetchedImages = await Promise.all(
          attachmentUrls.map((url, i) => (i === 0 ? Promise.resolve(firstImage) : fetchImageBuffer(url))),
        )
        const uploadedUrls = (
          await Promise.all(
            fetchedImages.map((img) => (img ? uploadImageToStorage(admin, img) : Promise.resolve(null))),
          )
        ).filter((url): url is string => Boolean(url))

        const { data: inserted, error } = await admin.from('properties').insert({
          title: parsed.title || 'Publicación importada de Facebook',
          price: cleanPropertyPrice(parsed.price),
          zone: parsed.zone || 'Mexicali',
          location: `${parsed.zone || 'Mexicali'}, Mexicali`,
          image: uploadedUrls[0] || '',
          images: uploadedUrls,
          whatsapp: (parsed.phone || '').replace(/\D/g, ''),
          cooling_type: parsed.AC_type,
          bedrooms: toRoomCount(parsed.bedrooms),
          bathrooms: toRoomCount(parsed.bathrooms),
          pets_policy: petsPolicyFrom(parsed.allowsPets),
          tags: [],
          status: 'Disponible',
          source: 'apify_facebook',
          needs_review: true,
          description: post.text || null,
          source_url: post.url || null,
          posted_at: post.time || null,
          source_group: post.groupTitle || null,
          import_batch_id: batchFor(post),
          image_hash: firstImage ? hashImage(firstImage) : null,
          source_post_key: sourceKey ?? null,
        }).select('id').maybeSingle()
        if (error) {
          if (error.code === '23505') return resolveConflict(admin, 'properties', sourceKey)
          throw error
        }
        return { status: 'saved', table: 'properties', id: (inserted?.id as string | undefined) ?? null }
      }
    },
    deadlineMs,
  )

  let saved = 0
  let duplicates = 0
  let ignored = 0
  let attempted = 0
  const errors: string[] = []
  results.forEach((result, index) => {
    const post = posts[index]
    if (!result) {
      outcomes.set(post, { status: 'deferred' }) // no se alcanzó a intentar por el límite de tiempo
      return
    }
    if (result.status === 'fulfilled') {
      outcomes.set(post, result.value)
      if (result.value.status === 'deferred') return // no le tocó turno de Gemini a tiempo, no cuenta como intento
      attempted++
      if (result.value.status === 'duplicate') duplicates++
      else if (result.value.status === 'ignored' || result.value.status === 'stale_target') ignored++
      else saved++
    } else {
      attempted++
      const message = errorToMessage(result.reason)
      console.error('Error procesando post de Apify:', message)
      errors.push(message)
      outcomes.set(post, { status: 'error', error: message })
    }
  })

  return { outcomes, geminiRequests, saved, duplicates, ignored, errors, attempted }
}

async function findSavedBySourceKey(
  admin: SupabaseClient,
  keys: string[],
): Promise<Map<string, { table: 'properties' | 'demands'; id: string }>> {
  const found = new Map<string, { table: 'properties' | 'demands'; id: string }>()
  if (keys.length === 0) return found
  for (const table of ['properties', 'demands'] as const) {
    const { data, error } = await admin.from(table).select('id, source_post_key').in('source_post_key', keys)
    if (error) throw error
    for (const row of data ?? []) found.set(row.source_post_key as string, { table, id: row.id as string })
  }
  return found
}

async function resolveConflict(
  admin: SupabaseClient,
  table: 'properties' | 'demands',
  sourceKey: string | undefined,
): Promise<PostOutcome> {
  if (sourceKey) {
    const { data } = await admin.from(table).select('id').eq('source_post_key', sourceKey).maybeSingle()
    if (data?.id) return { status: 'saved', table, id: data.id as string }
  }
  return { status: 'duplicate' }
}

function errorToMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  if (reason && typeof reason === 'object' && 'message' in reason) return String((reason as { message: unknown }).message)
  return 'Error desconocido'
}

// Publicación ya importada cuyo texto cambió en Facebook. Solo se
// actualiza si el registro sigue pendiente de revisión (needs_review =
// true, también en el WHERE para que sea seguro ante carreras): lo que el
// operador ya aprobó nunca se sobrescribe automáticamente.
async function updateExistingFromPost(
  post: ApifyPost,
  target: UpdateTarget,
  admin: SupabaseClient,
  geminiKey: string,
  waitForGeminiSlot: () => Promise<boolean>,
  deadlineMs: number | undefined,
  onRequest: () => void,
): Promise<PostOutcome> {
  const attachmentUrls = extractAttachmentUrls(post)
  const firstImage = attachmentUrls[0] ? await fetchImageBuffer(attachmentUrls[0]) : null
  if (!(await waitForGeminiSlot())) return { status: 'deferred' }
  const parsed = await parseWithGemini(post, geminiKey, firstImage, deadlineMs, 1, onRequest)
  if (parsed.ignore) return { status: 'ignored' }

  const patch =
    target.table === 'properties'
      ? {
          title: parsed.title || 'Publicación importada de Facebook',
          price: cleanPropertyPrice(parsed.price),
          zone: parsed.zone || 'Mexicali',
          location: `${parsed.zone || 'Mexicali'}, Mexicali`,
          whatsapp: (parsed.phone || '').replace(/\D/g, ''),
          cooling_type: parsed.AC_type,
          bedrooms: toRoomCount(parsed.bedrooms),
          bathrooms: toRoomCount(parsed.bathrooms),
          pets_policy: petsPolicyFrom(parsed.allowsPets),
          description: post.text || null,
        }
      : {
          message: post.text || '',
          budget: parsed.price != null ? String(parsed.price) : null,
          zone: parsed.zone || 'Mexicali',
        }

  const { data, error } = await admin
    .from(target.table)
    .update(patch)
    .eq('id', target.id)
    .eq('needs_review', true)
    .select('id')
  if (error) {
    if (error.code === '23505') return { status: 'duplicate' }
    throw error
  }
  if (!data || data.length === 0) return { status: 'stale_target' }
  return { status: 'updated', table: target.table, id: target.id }
}

// Arma el texto que ve el admin en el dashboard/logs. Sin esto, los posts
// que fallaron (ej. por la cuota de Gemini agotada) desaparecían del
// mensaje sin dejar rastro — se veían igual que si nunca se hubiera
// llamado a la IA, lo que hacía imposible saber si una corrida realmente
// probó una nueva clave de Gemini o si todo se resolvió antes de llegar
// a la IA (duplicados o posts de venta filtrados).
export function summarizeProcessResult(result: ProcessResult, remaining = 0): string {
  const { saved, duplicates, ignored, errors } = result
  const quotaErrors = errors.filter((e) => /quota|límite de solicitudes/i.test(e)).length

  let message = `${saved} publicación(es) guardada(s) como borrador, ${duplicates} ya existían, ${ignored} ignoradas (venta u otro)`
  if (errors.length > 0) {
    message += `, ${errors.length} con error`
    if (quotaErrors > 0) message += ' (parece ser el límite de Gemini)'
  }
  if (remaining > 0) message += `. Quedan ${remaining} más — dale clic otra vez para seguir.`
  return message
}
