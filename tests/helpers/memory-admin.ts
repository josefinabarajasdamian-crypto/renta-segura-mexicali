// Cliente de Supabase en memoria: solo lo que usa el guardado de publicaciones, con
// los índices únicos de producción.
import type { SupabaseClient } from '@supabase/supabase-js'

export type Row = Record<string, unknown>
const UNIQUE: Record<string, Array<(r: Row) => string | null>> = {
  properties: [
    (r) => (r.description ? `d:${r.description}` : null),
    (r) => (r.source_post_key ? `k:${r.source_post_key}` : null),
    (r) => (r.whatsapp && r.image_hash ? `w:${r.whatsapp}:${r.image_hash}` : null),
  ],
  demands: [(r) => `m:${r.message}`, (r) => (r.source_post_key ? `k:${r.source_post_key}` : null)],
}

/** `hold`: reglas de fotos en espera, como nace la base; las huellas se guardan pero no se entregan. */
export function memoryAdmin(seed: Partial<Record<'properties' | 'demands', Row[]>> = {}, { hold = false } = {}) {
  const tables: Record<string, Row[]> = { properties: [...(seed.properties ?? [])], demands: [...(seed.demands ?? [])] }
  const stored = new Set<string>()
  // Como la base: el registro reparte las huellas a las propiedades que usan cada foto.
  const prints = new Map<string, { url: string; hash: string | null; status: string; error?: string }>()
  const calls: Array<{ fn: string; args: Row }> = []
  const failing = new Set<string>()
  const sync = (p: Row, urls?: string[]) => {
    if (hold) return
    const images = (p.images ?? []) as string[]
    if (urls && !images.some((u) => urls.includes(u))) return
    const rows = images.map((u) => prints.get(u))
    const was = p.photos_state
    p.image_phashes = rows.flatMap((r) => r?.hash ?? [])
    p.photos_state = rows.some((r) => !r || r.status === 'pendiente') ? 'pendiente' : was === 'pendiente' && (p.image_phashes as string[]).length > 0 ? 'por_comparar' : (was ?? 'lista')
  }
  const distance = (a: string, b: string) => { let n = 0; for (let i = 0; i < a.length; i++) for (let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); x > 0; x &= x - 1) n++; return n }
  const rpcs: Record<string, (a: Row) => unknown> = {
    save_image_fingerprints: ({ p_rows }) => {
      const done: string[] = []
      for (const r of p_rows as Array<{ url: string; hash?: string; plain?: boolean; error?: string }>) {
        if (prints.get(r.url) && prints.get(r.url)?.status !== 'pendiente') continue
        prints.set(r.url, { url: r.url, hash: r.hash ?? null, status: r.hash ? 'lista' : r.plain ? 'lisa' : 'pendiente', error: r.error })
        if (!r.error) done.push(r.url)
      }
      for (const p of tables.properties) sync(p, done)
      return done.length
    },
    claim_image_fingerprints: ({ p_limit }) => {
      const urls = [...new Set(tables.properties.flatMap((p) => (p.images ?? []) as string[]))].filter((u) => (prints.get(u)?.status ?? 'pendiente') === 'pendiente' && !claimed.has(u)).slice(0, p_limit as number)
      urls.forEach((u) => claimed.add(u))
      return urls
    },
    similar_photo_properties: ({ p_hashes, p_exclude, p_before }) => hold ? [] : tables.properties.filter((p) => p.id !== p_exclude && (!p_before || String(p.created_at) <= String(p_before)) && ((p.image_phashes ?? []) as string[]).some((h) => (p_hashes as string[]).some((x) => distance(h, x) <= 5))).map((p) => p.id),
    finish_photo_check: ({ p_id, p_duplicate }) => {
      const p = tables.properties.find((x) => x.id === p_id) as Row
      p.photos_state = 'lista'; p.possible_duplicate_of ??= p_duplicate
      if (p_duplicate && p.needs_review) p.import_flags = [...((p.import_flags ?? []) as string[]), 'posible_repetida']
      return true
    },
  }
  const claimed = new Set<string>()
  let n = 0
  function query(table: string) {
    const filters: Array<(r: Row) => boolean> = []
    let mode: 'select' | 'insert' | 'update' = 'select'; let payload: Row = {}; let single = false
    const run = async () => {
      await new Promise((r) => setTimeout(r, 2)) // como en la red, dos consultas se entrelazan
      if (mode === 'insert') {
        const row: Row = { id: `${table}-${++n}`, status: 'Disponible', needs_review: true, created_at: new Date().toISOString(), posted_at: null, renewed_at: null, ...payload }
        if (UNIQUE[table].some((key) => key(row) !== null && tables[table].some((o) => key(o) === key(row)))) return { data: null, error: { code: '23505', message: 'duplicate key' } }
        if (table === 'properties' && (row.images as string[] | undefined)?.length) sync(row)
        tables[table].push(row)
        return { data: row, error: null }
      }
      const rows = (table === 'image_fingerprints' ? ([...prints.values()] as Row[]) : tables[table]).filter((r) => filters.every((f) => f(r)))
      if (mode === 'update') for (const r of rows) Object.assign(r, payload)
      return { data: single ? (rows[0] ?? null) : rows, error: null }
    }
    const q = {
      select: () => q, order: () => q, limit: () => q,
      insert: (r: Row) => { mode = 'insert'; payload = r; return q },
      update: (r: Row) => { mode = 'update'; payload = r; return q },
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
      neq: (c: string, v: unknown) => { filters.push((r) => r[c] !== v); return q },
      lte: (c: string, v: unknown) => { filters.push((r) => String(r[c]) <= String(v)); return q },
      is: (c: string, v: unknown) => { filters.push((r) => (r[c] ?? null) === v); return q },
      in: (c: string, v: unknown[]) => { filters.push((r) => v.includes(r[c])); return q },
      like: (c: string, v: string) => { filters.push((r) => String(r[c] ?? '').endsWith(v.slice(1))); return q },
      overlaps: (c: string, v: unknown[]) => { filters.push((r) => Array.isArray(r[c]) && (r[c] as unknown[]).some((x) => v.includes(x))); return q },
      maybeSingle: () => { single = true; return q },
      then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => run().then(ok, ko),
    }
    return q
  }
  const bucket = {
    upload: async (path: string) => { stored.add(path); return { error: null } },
    remove: async (names: string[]) => { names.forEach((x) => stored.delete(x)); return { error: null } },
    getPublicUrl: (path: string) => ({ data: { publicUrl: `https://store.test/property-images/${path}` } }),
  }
  const rpc = async (fn: string, args: Row) => { calls.push({ fn, args }); return failing.has(fn) ? { data: null, error: { message: `falló ${fn}` } } : { data: rpcs[fn](args), error: null } }
  const admin = { from: query, rpc, storage: { from: () => bucket } } as unknown as SupabaseClient
  return { admin, tables, stored, prints, calls, failing }
}
