'use client'

import { sortByPublicationDesc } from './dates'
import { ensureUpdated } from './approval'
import { hiddenReason, isPubliclyVisible, type HiddenReason } from './listing-expiry'
import { useEffect, useState } from 'react'
import { supabase, isSupabaseConfigured } from '@/lib/supabase'
import { debounce } from './debounce'

// Aprobar 50 anuncios seguidos emite 50 eventos: sin agruparlos, cada visitante
// conectado volvía a descargar el directorio completo 50 veces.
const REALTIME_DEBOUNCE_MS = 1500

export type PropertyStatus = 'Disponible' | 'En Trato' | 'Rentado'

export interface Property {
  id: string
  userId?: string
  images: string[]
  price: number | null
  title: string
  location: string
  zone: string
  tags: string[]
  whatsapp: string
  status: PropertyStatus
  createdAt: string
  propertyType?: string
  deposit?: number
  contractDuration?: string
  bedrooms?: number
  bathrooms?: number
  parking?: string
  coolingType?: string
  coolingUnits?: string
  electricityRate?: string
  petsPolicy?: string
  description?: string
  source?: string
  needsReview?: boolean
  sourceUrl?: string
  postedAt?: string
  sourceGroup?: string
  importBatchId?: string
  renewedAt?: string
  /** Avisos de la importación para quien revisa. */
  importFlags?: string[]
  possibleDuplicateOf?: string
}

export interface Demand {
  id: string
  userId?: string
  name: string
  anonymous?: boolean
  message: string
  budget: string | null
  zone: string
  tenants: string
  createdAt: string
  source?: string
  needsReview?: boolean
  sourceUrl?: string
  postedAt?: string
  sourceGroup?: string
  importBatchId?: string
}

export type NewProperty = Omit<Property, 'id' | 'status' | 'createdAt'> & {
  status?: PropertyStatus
}

export type NewDemand = Omit<Demand, 'id' | 'createdAt'>

interface PropertyRow {
  id: string
  user_id: string | null
  image: string
  images: string[] | null
  price: number | null
  title: string
  location: string
  zone: string
  tags: string[]
  whatsapp: string
  status: PropertyStatus
  created_at: string
  property_type: string | null
  deposit: number | null
  contract_duration: string | null
  bedrooms: number | null
  bathrooms: number | null
  parking: string | null
  cooling_type: string | null
  cooling_units: string | null
  electricity_rate: string | null
  pets_policy: string | null
  description: string | null
  source: string | null
  needs_review: boolean | null
  source_url: string | null
  posted_at: string | null
  source_group: string | null
  import_batch_id: string | null
  renewed_at?: string | null
  import_flags?: string[] | null
  possible_duplicate_of?: string | null
}

interface DemandRow {
  id: string
  user_id: string | null
  name: string
  anonymous: boolean
  message: string
  budget: string | null
  zone: string
  tenants: string
  created_at: string
  source: string | null
  needs_review: boolean | null
  source_url: string | null
  posted_at: string | null
  source_group: string | null
  import_batch_id: string | null
}

function rowToProperty(row: PropertyRow): Property {
  return {
    id: row.id,
    userId: row.user_id ?? undefined,
    images: row.images && row.images.length > 0 ? row.images : row.image ? [row.image] : [],
    price: row.price,
    title: row.title,
    location: row.location,
    zone: row.zone,
    tags: row.tags ?? [],
    whatsapp: row.whatsapp,
    status: row.status,
    createdAt: row.created_at,
    propertyType: row.property_type ?? undefined,
    deposit: row.deposit ?? undefined,
    contractDuration: row.contract_duration ?? undefined,
    bedrooms: row.bedrooms ?? undefined,
    bathrooms: row.bathrooms ?? undefined,
    parking: row.parking ?? undefined,
    coolingType: row.cooling_type ?? undefined,
    coolingUnits: row.cooling_units ?? undefined,
    electricityRate: row.electricity_rate ?? undefined,
    petsPolicy: row.pets_policy ?? undefined,
    description: row.description ?? undefined,
    source: row.source ?? undefined,
    needsReview: row.needs_review ?? undefined,
    sourceUrl: row.source_url ?? undefined,
    postedAt: row.posted_at ?? undefined,
    sourceGroup: row.source_group ?? undefined,
    importBatchId: row.import_batch_id ?? undefined,
    renewedAt: row.renewed_at ?? undefined,
    importFlags: row.import_flags ?? undefined,
    possibleDuplicateOf: row.possible_duplicate_of ?? undefined,
  }
}

function propertyToRow(input: NewProperty) {
  return {
    user_id: input.userId ?? null,
    image: input.images[0] ?? '',
    images: input.images,
    price: input.price,
    title: input.title,
    location: input.location,
    zone: input.zone,
    tags: input.tags,
    whatsapp: input.whatsapp,
    status: input.status ?? 'Disponible',
    property_type: input.propertyType ?? null,
    deposit: input.deposit ?? null,
    contract_duration: input.contractDuration ?? null,
    bedrooms: input.bedrooms ?? null,
    bathrooms: input.bathrooms ?? null,
    parking: input.parking ?? null,
    cooling_type: input.coolingType ?? null,
    cooling_units: input.coolingUnits ?? null,
    electricity_rate: input.electricityRate ?? null,
    pets_policy: input.petsPolicy ?? null,
    description: input.description ?? null,
    source: input.source ?? null,
  }
}

function rowToDemand(row: DemandRow): Demand {
  return {
    id: row.id,
    userId: row.user_id ?? undefined,
    name: row.name,
    anonymous: row.anonymous,
    message: row.message,
    budget: row.budget,
    zone: row.zone,
    tenants: row.tenants,
    createdAt: row.created_at,
    source: row.source ?? undefined,
    needsReview: row.needs_review ?? undefined,
    sourceUrl: row.source_url ?? undefined,
    postedAt: row.posted_at ?? undefined,
    sourceGroup: row.source_group ?? undefined,
    importBatchId: row.import_batch_id ?? undefined,
  }
}

export class SupabaseNotConfiguredError extends Error {
  constructor() {
    super(
      'Supabase no está configurado. Agrega NEXT_PUBLIC_SUPABASE_URL y NEXT_PUBLIC_SUPABASE_ANON_KEY en las variables de entorno.',
    )
    this.name = 'SupabaseNotConfiguredError'
  }
}

function requireClient() {
  if (!supabase) throw new SupabaseNotConfiguredError()
  return supabase
}

export async function getProperties(): Promise<Property[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('properties')
    .select('*')
    .eq('needs_review', false)
    .order('created_at', { ascending: false })
  if (error) throw error
  // Directorio público: solo lo vigente (no rentado y con menos de 30 días).
  return sortByPublicationDesc((data as PropertyRow[]).map(rowToProperty)).filter((p) => isPubliclyVisible(p))
}

export interface HiddenProperty extends Property {
  hiddenReason: HiddenReason
}

// Propiedades aprobadas que NO se muestran en el directorio (rentadas o vencidas),
// para que el operador las reactive. No se borran.
export async function getHiddenProperties(): Promise<HiddenProperty[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('properties')
    .select('*')
    .eq('needs_review', false)
    .order('created_at', { ascending: false })
  if (error) throw error
  const hidden: HiddenProperty[] = []
  for (const p of sortByPublicationDesc((data as PropertyRow[]).map(rowToProperty))) {
    const reason = hiddenReason(p)
    if (reason) hidden.push({ ...p, hiddenReason: reason })
  }
  return hidden
}

// Renovar vuelve a mostrar la propiedad 30 días más (sin tocar la fecha original de
// Facebook). Con reactivate también la deja como "Disponible" (útil si estaba "Rentado").
export async function renewProperty(id: string, opts: { reactivate?: boolean } = {}): Promise<void> {
  const client = requireClient()
  const { data, error } = await client
    .from('properties')
    .update({ renewed_at: new Date().toISOString(), ...(opts.reactivate ? { status: 'Disponible' } : {}) })
    .eq('id', id)
    .select('id')
  if (error) throw error
  ensureUpdated(data, 'la propiedad')
}

export async function getPropertiesByOwner(userId: string): Promise<Property[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('properties')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return (data as PropertyRow[]).map(rowToProperty)
}

export async function getPropertyById(id: string): Promise<Property | null> {
  const client = requireClient()
  const { data, error } = await client.from('properties').select('*').eq('id', id).maybeSingle()
  if (error) throw error
  return data ? rowToProperty(data as PropertyRow) : null
}

export async function saveProperty(input: NewProperty): Promise<Property> {
  const client = requireClient()
  const { data, error } = await client
    .from('properties')
    .insert(propertyToRow(input))
    .select()
    .single()
  if (error) throw error
  return rowToProperty(data as PropertyRow)
}

export async function updatePropertyStatus(id: string, newStatus: PropertyStatus): Promise<void> {
  const client = requireClient()
  const { error } = await client.from('properties').update({ status: newStatus }).eq('id', id)
  if (error) throw error
}

export async function deleteProperty(id: string): Promise<void> {
  const client = requireClient()
  const { error } = await client.from('properties').delete().eq('id', id)
  if (error) throw error
}

// Publicaciones importadas (p. ej. desde Apify/Facebook) que quedaron
// marcadas como needs_review = true, pendientes de revisión manual antes
// de aparecer en el Directorio o el Muro públicos.
export async function getPendingProperties(): Promise<Property[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('properties')
    .select('*')
    .eq('needs_review', true)
    .order('created_at', { ascending: false })
  if (error) throw error
  return sortByPublicationDesc((data as PropertyRow[]).map(rowToProperty))
}

/** `batchId`: aprobada junto con otras ("Publicar las N"), no después de verla una por una. */
export async function approveProperty(
  id: string,
  overrides: { title: string; price: number | null; zone: string },
  batchId?: string,
): Promise<void> {
  const client = requireClient()
  const { data, error } = await client.rpc('publish_property', {
    p_id: id,
    p_title: overrides.title,
    p_price: overrides.price,
    p_zone: overrides.zone,
    p_batch: batchId ?? null,
  })
  if (error) throw error
  ensureUpdated(data ? [id] : [], 'la propiedad')
}

export async function getPendingDemands(): Promise<Demand[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('demands')
    .select('*')
    .eq('needs_review', true)
    .order('created_at', { ascending: false })
  if (error) throw error
  return sortByPublicationDesc((data as DemandRow[]).map(rowToDemand))
}

export async function approveDemand(id: string): Promise<void> {
  const client = requireClient()
  const { data, error } = await client.from('demands').update({ needs_review: false }).eq('id', id).select('id')
  if (error) throw error
  ensureUpdated(data, 'la solicitud')
}

export async function deleteDemand(id: string): Promise<void> {
  const client = requireClient()
  const { error } = await client.from('demands').delete().eq('id', id)
  if (error) throw error
}

export async function getDemands(): Promise<Demand[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('demands')
    .select('*')
    .eq('needs_review', false)
    .order('created_at', { ascending: false })
  if (error) throw error
  return sortByPublicationDesc((data as DemandRow[]).map(rowToDemand))
}

export async function saveDemand(input: NewDemand): Promise<Demand> {
  const client = requireClient()
  const { data, error } = await client
    .from('demands')
    .insert({
      user_id: input.userId ?? null,
      name: input.name,
      anonymous: input.anonymous ?? false,
      message: input.message,
      budget: input.budget,
      zone: input.zone,
      tenants: input.tenants,
    })
    .select()
    .single()
  if (error) throw error
  return rowToDemand(data as DemandRow)
}

export async function getDemandsByOwner(userId: string): Promise<Demand[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('demands')
    .select('*')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
  if (error) throw error
  return (data as DemandRow[]).map(rowToDemand)
}

export { formatRelativeTime } from './dates'

export function useProperties() {
  const [properties, setProperties] = useState<Property[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setError(new SupabaseNotConfiguredError())
      setLoading(false)
      return
    }

    let active = true

    async function load() {
      try {
        const data = await getProperties()
        if (active) {
          setProperties(data)
          setError(null)
        }
      } catch (err) {
        if (active) setError(err as Error)
      } finally {
        if (active) setLoading(false)
      }
    }

    load()
    const reload = debounce(load, REALTIME_DEBOUNCE_MS)

    const channel = supabase
      .channel('properties-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'properties' }, reload.call)
      .subscribe()

    return () => {
      active = false
      reload.cancel()
      supabase?.removeChannel(channel)
    }
  }, [])

  return { properties, loading, error }
}

export function useDemands() {
  const [demands, setDemands] = useState<Demand[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setError(new SupabaseNotConfiguredError())
      setLoading(false)
      return
    }

    let active = true

    async function load() {
      try {
        const data = await getDemands()
        if (active) {
          setDemands(data)
          setError(null)
        }
      } catch (err) {
        if (active) setError(err as Error)
      } finally {
        if (active) setLoading(false)
      }
    }

    load()
    const reload = debounce(load, REALTIME_DEBOUNCE_MS)

    const channel = supabase
      .channel('demands-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'demands' }, reload.call)
      .subscribe()

    return () => {
      active = false
      reload.cancel()
      supabase?.removeChannel(channel)
    }
  }, [])

  return { demands, loading, error }
}

export function useMyProperties(userId: string | null | undefined) {
  const [properties, setProperties] = useState<Property[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setError(new SupabaseNotConfiguredError())
      setLoading(false)
      return
    }
    if (!userId) {
      setProperties([])
      setLoading(false)
      return
    }

    let active = true

    async function load() {
      try {
        const data = await getPropertiesByOwner(userId as string)
        if (active) {
          setProperties(data)
          setError(null)
        }
      } catch (err) {
        if (active) setError(err as Error)
      } finally {
        if (active) setLoading(false)
      }
    }

    load()
    const reload = debounce(load, REALTIME_DEBOUNCE_MS)

    const channel = supabase
      .channel(`my-properties-${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'properties', filter: `user_id=eq.${userId}` },
        reload.call,
      )
      .subscribe()

    return () => {
      active = false
      reload.cancel()
      supabase?.removeChannel(channel)
    }
  }, [userId])

  return { properties, loading, error }
}

export function useMyDemands(userId: string | null | undefined) {
  const [demands, setDemands] = useState<Demand[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setError(new SupabaseNotConfiguredError())
      setLoading(false)
      return
    }
    if (!userId) {
      setDemands([])
      setLoading(false)
      return
    }

    let active = true

    async function load() {
      try {
        const data = await getDemandsByOwner(userId as string)
        if (active) {
          setDemands(data)
          setError(null)
        }
      } catch (err) {
        if (active) setError(err as Error)
      } finally {
        if (active) setLoading(false)
      }
    }

    load()
    const reload = debounce(load, REALTIME_DEBOUNCE_MS)

    const channel = supabase
      .channel(`my-demands-${userId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'demands', filter: `user_id=eq.${userId}` },
        reload.call,
      )
      .subscribe()

    return () => {
      active = false
      reload.cancel()
      supabase?.removeChannel(channel)
    }
  }, [userId])

  return { demands, loading, error }
}

// Publicaciones importadas (Apify/Facebook) pendientes de revisión manual,
// usado en la página de revisión antes de publicarlas en el Directorio o
// el Muro públicos.
export function usePendingReview() {
  const [properties, setProperties] = useState<Property[]>([])
  const [demands, setDemands] = useState<Demand[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setError(new SupabaseNotConfiguredError())
      setLoading(false)
      return
    }

    let active = true

    async function load() {
      try {
        const [p, d] = await Promise.all([getPendingProperties(), getPendingDemands()])
        if (active) {
          setProperties(p)
          setDemands(d)
          setError(null)
        }
      } catch (err) {
        if (active) setError(err as Error)
      } finally {
        if (active) setLoading(false)
      }
    }

    load()
    const reload = debounce(load, REALTIME_DEBOUNCE_MS)

    const channel = supabase
      .channel('pending-review-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'properties' }, reload.call)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'demands' }, reload.call)
      .subscribe()

    return () => {
      active = false
      reload.cancel()
      supabase?.removeChannel(channel)
    }
  }, [])

  return { properties, demands, loading, error }
}

export function useHiddenProperties() {
  const [properties, setProperties] = useState<HiddenProperty[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setError(new SupabaseNotConfiguredError())
      setLoading(false)
      return
    }

    let active = true

    async function load() {
      try {
        const data = await getHiddenProperties()
        if (active) {
          setProperties(data)
          setError(null)
        }
      } catch (err) {
        if (active) setError(err as Error)
      } finally {
        if (active) setLoading(false)
      }
    }

    load()
    const reload = debounce(load, REALTIME_DEBOUNCE_MS)

    const channel = supabase
      .channel('hidden-properties-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'properties' }, reload.call)
      .subscribe()

    return () => {
      active = false
      reload.cancel()
      supabase?.removeChannel(channel)
    }
  }, [])

  return { properties, loading, error }
}

// Puntos de referencia ("cerca del Hospital General", "por Plaza
// Cachanilla") que el buscador usa para traducir lo que alguien escribe a
// una zona real. Cambian poco, así que un solo fetch al montar es
// suficiente — no hace falta suscripción en tiempo real.
export interface Landmark {
  id: string
  alias: string
  zoneKeyword: string
}

interface LandmarkRow {
  id: string
  alias: string
  zone_keyword: string
}

function rowToLandmark(row: LandmarkRow): Landmark {
  return { id: row.id, alias: row.alias, zoneKeyword: row.zone_keyword }
}

export async function getLandmarks(): Promise<Landmark[]> {
  const client = requireClient()
  const { data, error } = await client.from('landmarks').select('*').order('alias')
  if (error) throw error
  return (data as LandmarkRow[]).map(rowToLandmark)
}

export function useLandmarks() {
  const [landmarks, setLandmarks] = useState<Landmark[]>([])

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) return
    let active = true
    getLandmarks()
      .then((data) => {
        if (active) setLandmarks(data)
      })
      .catch(() => {
        if (active) setLandmarks([])
      })
    return () => {
      active = false
    }
  }, [])

  return landmarks
}

// Historial de extracciones lanzadas desde /dashboard/revision — una fila
// por cada clic en "Ejecutar extracción". Sirve para ver de qué corrida
// viene cada propiedad/solicitud pendiente (Property.importBatchId /
// Demand.importBatchId).
export interface ImportBatch {
  id: string
  fromDate: string | null
  toDate: string | null
  createdAt: string
}

interface ImportBatchRow {
  id: string
  from_date: string | null
  to_date: string | null
  created_at: string
}

function rowToImportBatch(row: ImportBatchRow): ImportBatch {
  return { id: row.id, fromDate: row.from_date, toDate: row.to_date, createdAt: row.created_at }
}

export async function getImportBatches(): Promise<ImportBatch[]> {
  const client = requireClient()
  const { data, error } = await client
    .from('import_requests')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(20)
  if (error) throw error
  return (data as ImportBatchRow[]).map(rowToImportBatch)
}

export function useImportBatches() {
  const [batches, setBatches] = useState<ImportBatch[]>([])

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) return
    let active = true
    getImportBatches()
      .then((data) => {
        if (active) setBatches(data)
      })
      .catch(() => {
        if (active) setBatches([])
      })
    return () => {
      active = false
    }
  }, [])

  return batches
}
