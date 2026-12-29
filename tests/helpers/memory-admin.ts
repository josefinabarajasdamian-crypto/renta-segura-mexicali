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

export function memoryAdmin(seed: Partial<Record<'properties' | 'demands', Row[]>> = {}) {
  const tables: Record<string, Row[]> = { properties: [...(seed.properties ?? [])], demands: [...(seed.demands ?? [])] }
  const stored = new Set<string>()
  let n = 0
  function query(table: string) {
    const filters: Array<(r: Row) => boolean> = []
    let mode: 'select' | 'insert' | 'update' = 'select'; let payload: Row = {}; let single = false
    const run = async () => {
      await new Promise((r) => setTimeout(r, 2)) // como en la red, dos consultas se entrelazan
      if (mode === 'insert') {
        const row: Row = { id: `${table}-${++n}`, status: 'Disponible', needs_review: true, created_at: new Date().toISOString(), posted_at: null, renewed_at: null, ...payload }
        if (UNIQUE[table].some((key) => key(row) !== null && tables[table].some((o) => key(o) === key(row)))) return { data: null, error: { code: '23505', message: 'duplicate key' } }
        tables[table].push(row)
        return { data: row, error: null }
      }
      const rows = tables[table].filter((r) => filters.every((f) => f(r)))
      if (mode === 'update') for (const r of rows) Object.assign(r, payload)
      return { data: single ? (rows[0] ?? null) : rows, error: null }
    }
    const q = {
      select: () => q, order: () => q, limit: () => q,
      insert: (r: Row) => { mode = 'insert'; payload = r; return q },
      update: (r: Row) => { mode = 'update'; payload = r; return q },
      eq: (c: string, v: unknown) => { filters.push((r) => r[c] === v); return q },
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
  const admin = { from: query, storage: { from: () => bucket } } as unknown as SupabaseClient
  return { admin, tables, stored }
}
