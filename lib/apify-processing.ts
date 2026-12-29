import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { petsPolicyFrom, toRoomCount } from './apify-sync/field-sanitizers.ts'
import { createClassifier, SaturatedError, type Classifier, type FetchedImage, type GeminiQuota, type ParsedListing } from './apify-sync/gemini.ts'
import { perceptualHash } from './apify-sync/image-hash.ts'
import { compareProperties, strongestMatch, type Comparison } from './apify-sync/duplicates.ts'
import {
  ageFlags, discardWithoutAi, isSalePost, looksLikeRental, readPost, samePhoneKey,
  type DiscardReason, type ImportFlag, type PostContent,
} from './apify-sync/post-content.ts'
import { hiddenReason, type ExpiryInput } from './listing-expiry.ts'

const PROPERTY_IMAGES_BUCKET = 'property-images'

export interface ApifyAttachment {
  id?: string
  thumbnail?: string
  photo_image?: { uri?: string }
  image?: { uri?: string }
}

export interface ApifySharedPost {
  text?: string
  title?: string
  price?: string
  location?: string
  url?: string
  time?: string
  link?: string
  actionLink?: { url?: string }
  media?: ApifyAttachment[]
  attachments?: ApifyAttachment[]
}

export interface ApifyPost {
  text?: string
  /** Ficha de venta de Facebook: a veces es lo único que trae la publicación. */
  title?: string
  price?: string
  location?: string
  sharedPost?: ApifySharedPost | null
  link?: string
  actionLink?: { url?: string }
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

// Nunca guardamos 0 como precio real: si no hay un precio confiable, null.
function cleanPropertyPrice(price: number | null): number | null {
  if (price == null || !Number.isFinite(price) || price < 1000) return null
  return price
}

async function fetchImageBuffer(url: string): Promise<FetchedImage | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) })
    if (!res.ok) return null
    return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'image/jpeg' }
  } catch {
    return null
  }
}

function hashImage(image: FetchedImage): string {
  return createHash('sha256').update(image.buffer).digest('hex')
}

// Las URLs de Facebook caducan a los pocos días, así que la foto se guarda en
// nuestro propio bucket.
async function uploadImageToStorage(admin: SupabaseClient, image: FetchedImage): Promise<string | null> {
  const ext = image.mimeType.split('/')[1]?.split('+')[0] || 'jpg'
  const path = `apify-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}.${ext}`
  const { error } = await admin.storage.from(PROPERTY_IMAGES_BUCKET).upload(path, image.buffer, { contentType: image.mimeType })
  if (error) return null
  return admin.storage.from(PROPERTY_IMAGES_BUCKET).getPublicUrl(path).data.publicUrl
}

export async function removeStoredImages(admin: SupabaseClient, urls: string[]): Promise<void> {
  const names = urls.map((u) => u.split(`/${PROPERTY_IMAGES_BUCKET}/`)[1]).filter((n): n is string => Boolean(n))
  if (names.length > 0) await admin.storage.from(PROPERTY_IMAGES_BUCKET).remove(names)
}

async function uploadAll(admin: SupabaseClient, images: FetchedImage[]): Promise<string[]> {
  return (await Promise.all(images.map((i) => uploadImageToStorage(admin, i)))).filter((u): u is string => Boolean(u))
}

// Si se pasa deadlineMs, deja de arrancar posts nuevos una vez que se cumple (los que
// ya estaban en curso sí terminan). Las posiciones que no se intentaron quedan "undefined".
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>, deadlineMs?: number): Promise<Array<PromiseSettledResult<R> | undefined>> {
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

/** Por qué se decidió lo que se decidió. Se guarda con la publicación. */
export interface Decision {
  by: 'regla' | 'ia' | 'operador'
  reason: DiscardReason | 'repetida' | 'descarte_dudoso' | 'republicada' | 'ya_publicada' | 'oferta' | 'solicitud'
  detail?: string
  confidence?: number
  /** Anuncio con el que se comparó. */
  property_id?: string
}

type Target = 'properties' | 'demands'

export type PostOutcome =
  | { status: 'saved'; table: Target; id: string | null; decision?: Decision }
  | { status: 'updated'; table: Target; id: string }
  | { status: 'duplicate' | 'ignored'; decision?: Decision }
  | { status: 'deferred' | 'stale_target' }
  /** Decide una persona. Conserva las fotos, que en Facebook caducan. */
  | { status: 'review'; decision: Decision; images: string[] }
  /** Gemini sin capacidad: no cuenta como intento. */
  | { status: 'saturated'; retryInSeconds: number; error: string; images?: string[] }
  | { status: 'error'; error: string }

export type UpdateTarget = { table: Target; id: string }

/** Lo que la cola ya sabe de una publicación que se vuelve a evaluar. */
export interface PostContext {
  /** Se recuperó del historial: siempre queda señalada. */
  recovered?: boolean
  /** El operador indicó que sí es una renta: la IA solo llena los datos. */
  forced?: boolean
  images?: string[]
}

export interface ProcessResult {
  outcomes: Map<ApifyPost, PostOutcome>
  geminiRequests: number
}

interface ExistingProperty {
  id: string
  whatsapp: string | null
  price: number | null
  zone: string | null
  bedrooms: number | null
  description: string | null
  image_phashes: string[] | null
  images: string[] | null
  needs_review: boolean | null
  status: string
  created_at: string
  posted_at: string | null
  renewed_at: string | null
}
const EXISTING_COLUMNS = 'id, whatsapp, price, zone, bedrooms, description, image_phashes, images, needs_review, status, created_at, posted_at, renewed_at'

const expiryOf = (p: ExistingProperty): ExpiryInput => ({ status: p.status, createdAt: p.created_at, postedAt: p.posted_at, renewedAt: p.renewed_at })
/** Si el anuncio anterior ya no se muestra, el nuevo es noticia: la propiedad vuelve a estar disponible. */
const isCurrent = (p: ExistingProperty) => hiddenReason(expiryOf(p)) === null

// Clasifica cada publicación y la guarda como borrador pendiente de revisión. Nunca
// publica. Lo usa la cola incremental (webhook, reloj y "Procesar pendientes").
export async function processApifyPosts(
  posts: ApifyPost[],
  admin: SupabaseClient,
  geminiKey: string,
  quota: GeminiQuota,
  options: {
    deadlineMs?: number
    updateTargets?: Map<ApifyPost, UpdateTarget>
    batchIds?: Map<ApifyPost, string>
    // Clave de la cola (fb_scraped_posts.dedup_key): hace idempotente el
    // guardado si el proceso muere entre guardar y confirmar la cola.
    sourceKeys?: Map<ApifyPost, string>
    contexts?: Map<ApifyPost, PostContext>
    classifier?: Classifier
    fetchImage?: (url: string) => Promise<FetchedImage | null>
  } = {},
): Promise<ProcessResult> {
  const { deadlineMs, updateTargets, batchIds, sourceKeys, contexts, fetchImage = fetchImageBuffer } = options
  const classifier = options.classifier ?? createClassifier(geminiKey, quota, { deadlineMs })
  const alreadySaved = await findSavedBySourceKey(admin, [...(sourceKeys?.values() ?? [])])
  const outcomes = new Map<ApifyPost, PostOutcome>()
  const contents = new Map(posts.map((p) => [p, readPost(p)]))

  // Copias exactas en la misma tanda: solo se clasifica una.
  const seenTexts = new Set<string>()
  posts = posts.filter((post) => {
    const { body } = contents.get(post) as PostContent
    if (!body || updateTargets?.has(post)) return true
    if (seenTexts.has(body)) {
      // Se pospone: si la primera no llega a guardarse, esta se clasifica por sí misma.
      outcomes.set(post, { status: 'deferred' })
      return false
    }
    seenTexts.add(body)
    return true
  })

  // Comparar y guardar va de uno en uno: dos copias en paralelo no se verían entre sí.
  let tail: Promise<unknown> = Promise.resolve()
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }

  // Gemini puede tardar días en responder y las fotos de Facebook caducan antes: lo que
  // parece una renta guarda las suyas aunque todavía no se pueda clasificar.
  const handle = async (post: ApifyPost): Promise<PostOutcome> => {
    const kept = contexts?.get(post)?.images ?? []
    try {
      const outcome = await classify(post)
      // Las fotos apartadas de algo que no se importó ya no hacen falta.
      if (kept.length > 0 && (outcome.status === 'ignored' || outcome.status === 'duplicate')) await removeStoredImages(admin, kept).catch(() => undefined)
      return outcome
    } catch (err) {
      if (!(err instanceof SaturatedError)) throw err
      const content = contents.get(post) as PostContent
      const rescue = kept.length === 0 && !updateTargets?.has(post) && looksLikeRental(content)
      const images = rescue ? await uploadAll(admin, await fetchAll(content.photos, fetchImage)) : []
      return { status: 'saturated', retryInSeconds: err.retryInSeconds, error: err.message, ...(images.length > 0 ? { images } : {}) }
    }
  }

  const classify = async (post: ApifyPost): Promise<PostOutcome> => {
    const sourceKey = sourceKeys?.get(post)
    const context = contexts?.get(post) ?? {}
    const content = contents.get(post) as PostContent
    const updateTarget = updateTargets?.get(post)
    // Ya se había guardado en un intento interrumpido: se vincula sin Gemini.
    const saved = sourceKey ? alreadySaved.get(sourceKey) : undefined
    if (saved && !updateTarget) return { status: 'saved', table: saved.table, id: saved.id }

    if (!context.forced && !updateTarget) {
      const reason = discardWithoutAi(content)
      if (reason) return { status: 'ignored', decision: { by: 'regla', reason } }
    }
    if (content.body && !updateTarget) {
      const known = await findSameText(admin, content.body)
      if (known) return known
    }

    const photoUrls = context.images?.length ? context.images : content.photos
    // Sin texto, la IA necesita más de una foto para decidir.
    const aiImages = (await Promise.all(photoUrls.slice(0, content.body ? 1 : 3).map(fetchImage))).filter((i): i is FetchedImage => i !== null)
    const parsed = await classifier.classify(content, aiImages)
    if (!parsed) return { status: 'deferred' }
    if (updateTarget) return updateExisting(content, parsed, updateTarget, admin)

    const evidence: Decision = { by: 'ia', reason: parsed.reason ?? 'sin_relacion', ...(parsed.confidence !== null ? { confidence: parsed.confidence } : {}) }
    if (parsed.ignore && !context.forced) {
      // La IA dijo que no, pero los datos dicen que es una renta: no se pierde.
      if (!looksLikeRental(content)) return { status: 'ignored', decision: evidence }
      return {
        status: 'review',
        decision: { ...evidence, reason: 'descarte_dudoso', detail: parsed.reason ?? undefined },
        images: context.images?.length ? context.images : await uploadAll(admin, await fetchAll(photoUrls, fetchImage)),
      }
    }
    if (parsed.type === 'DEMAND' && !context.forced) {
      if (isSalePost(content)) return { status: 'ignored', decision: { by: 'regla', reason: 'venta' } }
      return saveDemand(post, content, parsed, admin, batchIds?.get(post), sourceKey)
    }

    const images = await fetchAll(photoUrls, fetchImage)
    const phashes = (await Promise.all(images.map((i) => perceptualHash(i.buffer)))).filter((h): h is string => h !== null)
    return oneAtATime(() => saveProperty(post, content, parsed, images, phashes, context, admin, batchIds?.get(post), sourceKey, fetchImage))
  }

  const results = await mapWithConcurrency(posts, 3, handle, deadlineMs)
  results.forEach((result, index) => {
    const post = posts[index]
    if (!result) outcomes.set(post, { status: 'deferred' }) // no se alcanzó a intentar
    else if (result.status === 'fulfilled') outcomes.set(post, result.value)
    else {
      const error = errorToMessage(result.reason)
      console.error('Error procesando post de Apify:', error)
      outcomes.set(post, { status: 'error', error })
    }
  })
  return { outcomes, geminiRequests: classifier.requests() }
}

const fetchAll = async (urls: string[], fetchImage: (url: string) => Promise<FetchedImage | null>) =>
  (await Promise.all(urls.map(fetchImage))).filter((i): i is FetchedImage => i !== null)

/** Mismo texto ya guardado: repetida si el anterior sigue a la vista; si venció, se propone reactivarlo. */
async function findSameText(admin: SupabaseClient, body: string): Promise<PostOutcome | null> {
  const [property, demand] = await Promise.all([
    admin.from('properties').select(EXISTING_COLUMNS).eq('description', body).limit(1).maybeSingle(),
    admin.from('demands').select('id').eq('message', body).limit(1).maybeSingle(),
  ])
  if (property.error) throw property.error
  if (demand.error) throw demand.error
  if (property.data) return knownProperty(property.data as unknown as ExistingProperty, 'mismo texto')
  return demand.data ? { status: 'duplicate', decision: { by: 'regla', reason: 'repetida', detail: 'mismo texto' } } : null
}

function knownProperty(p: ExistingProperty, detail: string): PostOutcome {
  if (p.needs_review || isCurrent(p)) return { status: 'duplicate', decision: { by: 'regla', reason: 'repetida', detail, property_id: p.id } }
  return { status: 'review', decision: { by: 'regla', reason: 'republicada', detail, property_id: p.id }, images: [] }
}

async function saveDemand(post: ApifyPost, content: PostContent, parsed: ParsedListing, admin: SupabaseClient, batchId: string | undefined, sourceKey: string | undefined): Promise<PostOutcome> {
  const userName = getPostUserName(post)
  const { data, error } = await admin.from('demands').insert({
    name: userName || 'Usuario de Facebook',
    anonymous: !userName,
    message: content.body,
    budget: parsed.price != null ? String(parsed.price) : null,
    zone: parsed.zone || 'Mexicali',
    tenants: '1',
    source: 'apify_facebook',
    needs_review: true,
    source_url: post.url || null,
    posted_at: post.time || null,
    source_group: post.groupTitle || null,
    import_batch_id: batchId ?? null,
    source_post_key: sourceKey ?? null,
  }).select('id').maybeSingle()
  // 23505 = unique_violation: este mismo post ya se guardó o es un texto idéntico.
  if (error?.code === '23505') return resolveConflict(admin, 'demands', sourceKey)
  if (error) throw error
  return { status: 'saved', table: 'demands', id: (data?.id as string | undefined) ?? null, decision: { by: 'ia', reason: 'solicitud' } }
}

async function saveProperty(
  post: ApifyPost, content: PostContent, parsed: ParsedListing, images: FetchedImage[], phashes: string[], context: PostContext,
  admin: SupabaseClient, batchId: string | undefined, sourceKey: string | undefined, fetchImage: (url: string) => Promise<FetchedImage | null>,
): Promise<PostOutcome> {
  const listed = cleanPropertyPrice(content.price?.currency === 'MXN' ? content.price.amount : null)
  const price = cleanPropertyPrice(parsed.price) ?? listed
  const phone = samePhoneKey(parsed.phone) || content.phones[0] || ''
  const bedrooms = toRoomCount(parsed.bedrooms ?? content.listing?.bedrooms ?? null)
  const candidate = { phone, price, zone: parsed.zone, bedrooms, text: content.body, photos: phashes }
  const match = await findDuplicate(admin, candidate, fetchImage)
  if (match?.verdict === 'misma' && (match.match.needs_review || isCurrent(match.match))) {
    return { status: 'duplicate', decision: { by: 'regla', reason: 'repetida', detail: match.reasons.join(', '), property_id: match.match.id } }
  }

  const uploaded = context.images?.length ? context.images : await uploadAll(admin, images)
  const flags: ImportFlag[] = [
    ...(context.recovered ? (['recuperada'] as const) : []),
    ...ageFlags(post.time, content.sharedAt),
    ...(match ? (['posible_repetida'] as const) : []),
    ...(price === null || price > 120_000 || (listed !== null && Math.abs(price - listed) > 0.05 * listed) ? (['precio_dudoso'] as const) : []),
    ...(uploaded.length === 0 ? (['sin_fotos'] as const) : []),
  ]
  const { data, error } = await admin.from('properties').insert({
    title: parsed.title || 'Publicación importada de Facebook',
    price,
    zone: parsed.zone || 'Mexicali',
    location: `${parsed.zone || 'Mexicali'}, Mexicali`,
    image: uploaded[0] || '',
    images: uploaded,
    whatsapp: phone,
    cooling_type: parsed.AC_type,
    bedrooms,
    bathrooms: toRoomCount(parsed.bathrooms ?? content.listing?.bathrooms ?? null),
    pets_policy: petsPolicyFrom(parsed.allowsPets),
    tags: [],
    status: 'Disponible',
    source: 'apify_facebook',
    needs_review: true,
    description: content.body || null,
    source_url: post.url || null,
    posted_at: post.time || null,
    source_group: post.groupTitle || null,
    import_batch_id: batchId ?? null,
    image_hash: images[0] ? hashImage(images[0]) : null,
    image_phashes: phashes,
    import_flags: flags,
    possible_duplicate_of: match?.match.id ?? null,
    source_post_key: sourceKey ?? null,
  }).select('id').maybeSingle()
  if (error) {
    if (!context.images?.length) await removeStoredImages(admin, uploaded).catch(() => undefined)
    if (error.code === '23505') return resolveConflict(admin, 'properties', sourceKey, content.body, phone, images[0] ? hashImage(images[0]) : null)
    throw error
  }
  return { status: 'saved', table: 'properties', id: (data?.id as string | undefined) ?? null, decision: { by: context.forced ? 'operador' : 'ia', reason: 'oferta', ...(parsed.confidence !== null ? { confidence: parsed.confidence } : {}) } }
}

async function findDuplicate(
  admin: SupabaseClient,
  candidate: Candidate,
  fetchImage: (url: string) => Promise<FetchedImage | null>,
): Promise<(Comparison & { match: ExistingProperty }) | null> {
  const recent = () => admin.from('properties').select(EXISTING_COLUMNS).order('created_at', { ascending: false }).limit(60)
  const queries = [
    // El teléfono se guardó con y sin lada país.
    ...(candidate.phone ? [recent().like('whatsapp', `%${candidate.phone}`)] : []),
    ...(candidate.price !== null ? [recent().eq('price', candidate.price)] : []),
    ...(candidate.photos.length > 0 ? [recent().overlaps('image_phashes', candidate.photos)] : []),
  ]
  const found = new Map<string, ExistingProperty>()
  for (const { data, error } of await Promise.all(queries)) {
    if (error) throw error
    for (const row of (data ?? []) as unknown as ExistingProperty[]) found.set(row.id, { ...row, price: row.price === null ? null : Number(row.price) })
  }
  return compareWith(admin, candidate, [...found.values()], fetchImage)
}

type Candidate = { phone: string; price: number | null; zone: string | null; bedrooms: number | null; text: string; photos: string[] }

async function hashStored(images: string[] | null, fetchImage: (url: string) => Promise<FetchedImage | null>): Promise<string[]> {
  const stored = await fetchAll((images ?? []).filter((u) => u.startsWith('https://')).slice(0, 6), fetchImage)
  return (await Promise.all(stored.map((i) => perceptualHash(i.buffer)))).filter((h): h is string => h !== null)
}

async function compareWith(
  admin: SupabaseClient, candidate: Candidate, existing: ExistingProperty[], fetchImage: (url: string) => Promise<FetchedImage | null>, saveHashes = true,
): Promise<(Comparison & { match: ExistingProperty }) | null> {
  const candidates = existing.map((p) => ({ ...p, phone: p.whatsapp, text: p.description, photos: p.image_phashes }))
  // Los anuncios anteriores a esta función no tienen huella de fotos: se calcula solo
  // para los que ya se parecen, y se guarda.
  const pending = candidates.filter((c) => !c.photos?.length && c.images?.length && compareProperties({ ...candidate, photos: null }, c).reasons.length >= 2).slice(0, 3)
  await Promise.all(pending.map(async (c) => {
    c.photos = await hashStored(c.images, fetchImage)
    if (saveHashes && c.photos.length > 0) await admin.from('properties').update({ image_phashes: c.photos }).eq('id', c.id)
  }))
  return strongestMatch(candidate, candidates)
}

/**
 * Compara con las reglas actuales los borradores importados antes de que existieran (los
 * que no tienen huella de fotos). Solo señala: no elimina nada ni toca lo publicado, y
 * cada borrador se revisa una vez.
 */
export async function reviewOldDrafts(admin: SupabaseClient, fetchImage: (url: string) => Promise<FetchedImage | null> = fetchImageBuffer): Promise<{ reviewed: number; flagged: number }> {
  const drafts = await admin.from('properties').select(`${EXISTING_COLUMNS}, import_flags`).eq('source', 'apify_facebook').eq('needs_review', true).is('image_phashes', null).order('created_at', { ascending: true }).limit(20)
  if (drafts.error) throw drafts.error
  const rows = (drafts.data ?? []) as unknown as Array<ExistingProperty & { import_flags: string[] | null }>
  if (rows.length === 0) return { reviewed: 0, flagged: 0 }
  const all = await admin.from('properties').select(EXISTING_COLUMNS).order('created_at', { ascending: false }).limit(1000)
  if (all.error) throw all.error
  const catalog = ((all.data ?? []) as unknown as ExistingProperty[]).map((p) => ({ ...p, price: p.price === null ? null : Number(p.price) }))
  let reviewed = 0
  let flagged = 0
  for (const draft of rows) {
    const photos = await hashStored(draft.images, fetchImage)
    // Tiene fotos pero hoy no se pudieron leer: se intenta la próxima vez.
    if (photos.length === 0 && draft.images?.length) continue
    const candidate = { phone: draft.whatsapp ?? '', price: draft.price === null ? null : Number(draft.price), zone: draft.zone, bedrooms: draft.bedrooms, text: draft.description ?? '', photos }
    // Solo contra lo que llegó antes: así una pareja no se señala mutuamente.
    const match = await compareWith(admin, candidate, catalog.filter((p) => p.id !== draft.id && p.created_at <= draft.created_at), fetchImage, false)
    const { error } = await admin.from('properties').update({
      image_phashes: photos,
      ...(match ? { import_flags: [...new Set([...(draft.import_flags ?? []), 'posible_repetida'])], possible_duplicate_of: match.match.id } : {}),
    }).eq('id', draft.id).eq('needs_review', true)
    if (error) throw error
    reviewed++
    if (match) flagged++
  }
  return { reviewed, flagged }
}

async function findSavedBySourceKey(admin: SupabaseClient, keys: string[]): Promise<Map<string, UpdateTarget>> {
  const found = new Map<string, UpdateTarget>()
  if (keys.length === 0) return found
  for (const table of ['properties', 'demands'] as const) {
    const { data, error } = await admin.from(table).select('id, source_post_key').in('source_post_key', keys)
    if (error) throw error
    for (const row of data ?? []) found.set(row.source_post_key as string, { table, id: row.id as string })
  }
  return found
}

async function resolveConflict(admin: SupabaseClient, table: Target, sourceKey: string | undefined, body = '', phone = '', imageHash: string | null = null): Promise<PostOutcome> {
  if (sourceKey) {
    const { data } = await admin.from(table).select('id').eq('source_post_key', sourceKey).maybeSingle()
    if (data?.id) return { status: 'saved', table, id: data.id as string }
  }
  if (table === 'properties') {
    if (body) {
      const known = await findSameText(admin, body)
      if (known) return known
    }
    if (phone && imageHash) {
      const { data } = await admin.from('properties').select(EXISTING_COLUMNS).eq('whatsapp', phone).eq('image_hash', imageHash).limit(1).maybeSingle()
      if (data) return knownProperty(data as unknown as ExistingProperty, 'mismo teléfono y misma foto')
    }
  }
  return { status: 'duplicate', decision: { by: 'regla', reason: 'repetida' } }
}

function errorToMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  if (reason && typeof reason === 'object' && 'message' in reason) return String((reason as { message: unknown }).message)
  return 'Error desconocido'
}

// Publicación ya importada cuyo texto cambió en Facebook. Solo se actualiza si el
// registro sigue pendiente de revisión (también en el WHERE, contra carreras): lo que
// el operador ya aprobó nunca se sobrescribe automáticamente.
async function updateExisting(content: PostContent, parsed: ParsedListing, target: UpdateTarget, admin: SupabaseClient): Promise<PostOutcome> {
  if (parsed.ignore) return { status: 'ignored', decision: { by: 'ia', reason: parsed.reason ?? 'sin_relacion' } }
  const patch = target.table === 'properties'
    ? {
        title: parsed.title || 'Publicación importada de Facebook',
        price: cleanPropertyPrice(parsed.price) ?? cleanPropertyPrice(content.price?.currency === 'MXN' ? content.price.amount : null),
        zone: parsed.zone || 'Mexicali',
        location: `${parsed.zone || 'Mexicali'}, Mexicali`,
        whatsapp: samePhoneKey(parsed.phone) || content.phones[0] || '',
        cooling_type: parsed.AC_type,
        bedrooms: toRoomCount(parsed.bedrooms ?? content.listing?.bedrooms ?? null),
        bathrooms: toRoomCount(parsed.bathrooms ?? content.listing?.bathrooms ?? null),
        pets_policy: petsPolicyFrom(parsed.allowsPets),
        description: content.body || null,
      }
    : { message: content.body, budget: parsed.price != null ? String(parsed.price) : null, zone: parsed.zone || 'Mexicali' }

  const { data, error } = await admin.from(target.table).update(patch).eq('id', target.id).eq('needs_review', true).select('id')
  if (error) {
    if (error.code === '23505') return { status: 'duplicate' }
    throw error
  }
  if (!data || data.length === 0) return { status: 'stale_target' }
  return { status: 'updated', table: target.table, id: target.id }
}
