// Huella de cada foto guardada, calculada una sola vez. El registro vive en la base
// (image_fingerprints), que reparte el resultado a las propiedades. Sin IA ni Apify.
import type { SupabaseClient } from '@supabase/supabase-js'
import type { FetchedImage } from '../apify-sync/gemini.ts'
import { readFingerprint } from '../apify-sync/image-hash.ts'

export type FetchImage = (url: string) => Promise<FetchedImage | null>
type Fingerprint = { hash: string } | { plain: true } | { error: string }
const MAX_BYTES = 20 * 1024 * 1024

export async function fetchImageBuffer(url: string): Promise<FetchedImage | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8_000) })
    if (!res.ok || Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) return null
    return { buffer: Buffer.from(await res.arrayBuffer()), mimeType: res.headers.get('content-type') || 'image/jpeg' }
  } catch {
    return null
  }
}

// La misma foto en memoria pasa por la IA, la comparación y el guardado: se calcula una vez.
const computed = new WeakMap<Buffer, Promise<Fingerprint>>()
function fingerprint(image: FetchedImage): Promise<Fingerprint> {
  let result = computed.get(image.buffer)
  if (!result) {
    result = readFingerprint(image.buffer).then((hash) => (hash ? { hash } : { plain: true as const }), (err) => ({ error: err instanceof Error ? err.message : 'ilegible' }))
    computed.set(image.buffer, result)
  }
  return result
}

/** Huellas de fotos en memoria, en orden. Las que no se pueden leer se omiten. */
export async function hashesOf(images: FetchedImage[]): Promise<string[]> {
  return (await Promise.all(images.map(fingerprint))).flatMap((f) => ('hash' in f ? [f.hash] : []))
}

async function save(admin: SupabaseClient, rows: Array<{ url: string } & Fingerprint>): Promise<void> {
  if (rows.length === 0) return
  const { error } = await admin.rpc('save_image_fingerprints', { p_rows: rows })
  if (error) throw error
}

/** Anota las huellas de fotos recién guardadas. Si falla, la base las deja en cola: nunca detiene el guardado. */
export async function registerPhotos(admin: SupabaseClient, photos: Array<{ url: string; image: FetchedImage }>): Promise<void> {
  try {
    await save(admin, await Promise.all(photos.map(async ({ url, image }) => ({ url, ...(await fingerprint(image)) }))))
  } catch (err) {
    console.warn('[huellas] quedan en cola:', err instanceof Error ? err.message : (err as { message?: string } | null)?.message)
  }
}

/** Solo se descargan fotos del almacén del proyecto. */
function isOurs(url: string): boolean {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL
  try {
    return !base || new URL(url).host === new URL(base).host
  } catch {
    return false
  }
}

async function compute(url: string, fetchImage: FetchImage): Promise<{ url: string } & Fingerprint> {
  const image = isOurs(url) ? await fetchImage(url).catch(() => null) : null
  return { url, ...(image ? await fingerprint(image) : { error: 'no se pudo descargar' }) }
}

/** Huellas de fotos guardadas, en orden: las conocidas se leen y solo se calculan las que faltan. */
export async function storedHashes(admin: SupabaseClient, urls: string[], fetchImage: FetchImage): Promise<string[]> {
  if (urls.length === 0) return []
  const { data } = await admin.from('image_fingerprints').select('url, hash, status').in('url', urls)
  const known = new Map(((data ?? []) as Array<{ url: string; hash: string | null; status: string }>).filter((r) => r.status !== 'pendiente').map((r) => [r.url, r.hash]))
  const fresh = await Promise.all(urls.filter((u) => !known.has(u)).map((u) => compute(u, fetchImage)))
  await save(admin, fresh).catch(() => undefined)
  for (const f of fresh) if ('hash' in f) known.set(f.url, f.hash)
  return urls.flatMap((u) => known.get(u) ?? [])
}

/** Vacía la cola de fotos sin huella hasta que se acabe o se agote el tiempo. */
export async function processPhotoQueue(admin: SupabaseClient, deadlineMs: number, fetchImage: FetchImage = fetchImageBuffer): Promise<{ done: number; failed: number }> {
  const total = { done: 0, failed: 0 }
  while (Date.now() < deadlineMs) {
    const { data, error } = await admin.rpc('claim_image_fingerprints', { p_limit: 10 })
    if (error) throw error
    const urls = (data ?? []) as string[]
    if (urls.length === 0) break
    const rows = await Promise.all(urls.map((u) => compute(u, fetchImage)))
    await save(admin, rows)
    const failed = rows.filter((r) => 'error' in r).length
    total.failed += failed
    total.done += rows.length - failed
  }
  return total
}
