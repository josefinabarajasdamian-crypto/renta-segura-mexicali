// Configuración de extracción del proyecto. Supabase es la fuente de verdad
// (apify_extraction_config y fb_groups); la Task y el Schedule de Apify son una
// copia que se genera desde aquí. Funciones puras, sin red ni base de datos.
import { cronForInterval, FALLBACK_USD_PER_POST, windowMinutesForInterval, type IntervalHours, type Volume } from './control.ts'

export interface ExtractionConfig {
  actor_id: string
  /** Input general de la Task, sin grupos. */
  input: { resultsLimit: number; onlyPostsNewerThan: string; [key: string]: unknown }
  task_options: Record<string, unknown>
  cron: string
  timezone: string
  default_budget_usd: number
  version: number
  /** Se restauró la copia original de Apify: no sincronizar hasta que lo pida el operador. */
  restored_at: string | null
}

export interface FbGroup {
  group_key: string
  url: string
  name: string | null
  status: 'active' | 'paused'
  /** null = el máximo general. */
  results_limit: number | null
}

export interface Project {
  config: ExtractionConfig
  /** Sin los eliminados. */
  groups: FbGroup[]
}

/**
 * El Actor aplica un solo máximo por corrida, así que cada máximo distinto es
 * otra corrida del mismo horario. Dos a la vez caben en la memoria (8 GB) de
 * una cuenta gratuita; más se rechazarían al arrancar.
 */
export const MAX_DISTINCT_LIMITS = 2

/** Enlace de un grupo → su forma única. Null si no es de un grupo de Facebook. */
export function parseGroupUrl(value: unknown): { key: string; url: string } | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return null
  }
  if (!/^(www\.|m\.|mbasic\.|web\.|touch\.)?facebook\.com$/i.test(url.hostname)) return null
  const slug = url.pathname.match(/^\/groups\/([A-Za-z0-9._-]+)(\/|$)/)?.[1]
  // /groups/feed, /groups/discover… son páginas de Facebook, no grupos.
  if (!slug || ['feed', 'discover', 'joins', 'create', 'search'].includes(slug.toLowerCase())) return null
  // La misma clave que usan los checkpoints y la cola (groupKeyFromUrl).
  return { key: `g:${slug.toLowerCase()}`, url: `https://www.facebook.com/groups/${slug}` }
}

export const activeGroups = (p: Project) => p.groups.filter((g) => g.status === 'active')
export const groupLimit = (p: Project, g: FbGroup) => g.results_limit ?? p.config.input.resultsLimit

export type RunInput = Record<string, unknown> & { startUrls: Array<{ url: string }>; resultsLimit: number }

/** Una entrada por corrida: los grupos activos, separados por su máximo. */
export function runInputs(p: Project, override: Record<string, unknown> = {}): RunInput[] {
  const byLimit = new Map<number, string[]>()
  for (const g of activeGroups(p)) byLimit.set(groupLimit(p, g), [...(byLimit.get(groupLimit(p, g)) ?? []), g.url])
  return [...byLimit.entries()]
    .sort(([a], [b]) => a - b)
    .map(([limit, urls]) => ({ ...p.config.input, ...override, startUrls: urls.sort().map((url) => ({ url })), resultsLimit: limit }))
}

/** Máximo de publicaciones de un ciclo completo de corridas. */
export function projectVolume(p: Project): Volume {
  const groups = activeGroups(p)
  return { groups: groups.length, runs: runInputs(p).length, maxPosts: groups.reduce((n, g) => n + groupLimit(p, g), 0) }
}

/**
 * Tope de costo que aplica la propia Apify a cada corrida. Lleva un margen sobre
 * el máximo teórico: solo actúa si el Actor se sale de lo previsto o sube de precio.
 */
export function runCapUsd(input: RunInput, usdPerPost = FALLBACK_USD_PER_POST): number {
  const max = input.startUrls.length * input.resultsLimit * Math.max(usdPerPost, FALLBACK_USD_PER_POST)
  return Math.ceil((max * 1.25 + 0.01) * 100) / 100
}

export interface DesiredState {
  input: RunInput
  options: Record<string, unknown>
  cron: string
  timezone: string
  /** Acciones del Schedule: sin input propio si basta con el de la Task. */
  overrides: Array<RunInput | null>
}

/** Lo que Apify debe tener. Null si no hay grupos activos: no hay nada que extraer. */
export function desiredState(p: Project): DesiredState | null {
  const inputs = runInputs(p)
  if (inputs.length === 0) return null
  return {
    input: inputs[0],
    options: { ...p.config.task_options, maxTotalChargeUsd: Math.max(...inputs.map((i) => runCapUsd(i))) },
    cron: p.config.cron,
    timezone: p.config.timezone,
    overrides: inputs.length === 1 ? [null] : inputs,
  }
}

/** Frecuencia y ventana van siempre juntas: la ventana cubre el intervalo con solape. */
export function withInterval(c: ExtractionConfig, hours: IntervalHours): Pick<ExtractionConfig, 'cron' | 'input'> {
  const minute = Number(c.cron.match(/^(\d+) /)?.[1] ?? 0)
  return { cron: cronForInterval(hours, minute), input: { ...c.input, onlyPostsNewerThan: `${windowMinutesForInterval(hours)} minutes` } }
}

// ---- Esquema oficial del Actor -------------------------------------------

export interface InputSchema {
  required?: string[]
  properties?: Record<string, { type?: string | string[]; enum?: unknown[]; minimum?: number; maximum?: number; pattern?: string }>
}

const typeOf = (v: unknown) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v === 'number' && Number.isInteger(v) ? 'integer' : typeof v)

/** Errores del input según el esquema publicado por el Actor. Cita campos, nunca valores. */
export function inputErrors(schema: InputSchema, input: Record<string, unknown>): string[] {
  const props = schema.properties ?? {}
  const errors = (schema.required ?? []).filter((k) => input[k] === undefined).map((k) => `falta ${k}`)
  for (const [key, value] of Object.entries(input)) {
    const rule = props[key]
    if (!rule) {
      errors.push(`${key} no existe en el Actor`)
      continue
    }
    const types = [rule.type ?? []].flat()
    const actual = typeOf(value)
    if (types.length > 0 && !types.includes(actual) && !(actual === 'integer' && types.includes('number'))) errors.push(`${key} debe ser ${types.join(' o ')}`)
    else if (rule.enum && !rule.enum.includes(value)) errors.push(`${key} tiene una opción no admitida`)
    else if (typeof value === 'number' && ((rule.minimum !== undefined && value < rule.minimum) || (rule.maximum !== undefined && value > rule.maximum))) errors.push(`${key} está fuera de rango`)
    else if (typeof value === 'string' && rule.pattern && !new RegExp(rule.pattern).test(value)) errors.push(`${key} no tiene el formato esperado`)
  }
  return errors
}

/** Solo los campos del esquema: nada ajeno (cookies, claves) entra a la configuración. */
export function pickSchemaFields(schema: InputSchema, input: Record<string, unknown>): Record<string, unknown> {
  const known = schema.properties ?? {}
  return Object.fromEntries(Object.entries(input).filter(([k, v]) => k in known && v !== undefined && v !== null))
}
