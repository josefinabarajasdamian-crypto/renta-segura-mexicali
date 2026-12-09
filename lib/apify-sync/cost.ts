// Costo REAL de Apify a partir del uso facturable de cada corrida
// (`usageTotalUsd`), no de una tarifa por resultado.
//
// Defecto RS-008: el panel estimaba "resultados × $5/1000" y mostraba $0.21 en
// 30 días y $59/mes para el perfil de 15 min, pero el gasto medido fue de
// $0.297 en 6 h (~$25/mes cada hora, ~$100/mes cada 15 min): el costo por
// corrida incluye cómputo y arranque, no solo los resultados.

const DAY_MS = 86_400_000
const RUNS_PER_MONTH = { every60min: 24 * 30, every30min: 48 * 30, every15min: 96 * 30 } as const

export interface ApifyRunUsage {
  startedAt: string
  usageTotalUsd: number | null | undefined
  origin?: string | null
}

export interface ApifyUsageSummary {
  /** Gasto real sumado de las corridas de los últimos 30 días (las que trae la consulta). */
  spent30dUsd: number
  /** Corridas con costo conocido dentro de los 30 días. */
  runs: number
  /** Costo medio por corrida usado para proyectar. */
  avgPerRunUsd: number
  /** 'programadas' si hay al menos 3 corridas del Schedule; si no, 'todas'. */
  basis: 'programadas' | 'todas'
  monthlyUsdAt60min: number
  monthlyUsdAt30min: number
  monthlyUsdAt15min: number
}

const round2 = (n: number) => Math.round(n * 100) / 100

export function summarizeApifyUsage(runs: readonly ApifyRunUsage[], now: number = Date.now()): ApifyUsageSummary | null {
  const recent = runs.filter((r) => {
    const t = new Date(r.startedAt).getTime()
    return Number.isFinite(t) && now - t <= 30 * DAY_MS && typeof r.usageTotalUsd === 'number' && Number.isFinite(r.usageTotalUsd) && r.usageTotalUsd >= 0
  })
  if (recent.length === 0) return null

  const scheduled = recent.filter((r) => r.origin === 'SCHEDULER')
  const basisRuns = scheduled.length >= 3 ? scheduled : recent
  const avg = basisRuns.reduce((acc, r) => acc + (r.usageTotalUsd as number), 0) / basisRuns.length
  const spent = recent.reduce((acc, r) => acc + (r.usageTotalUsd as number), 0)

  return {
    spent30dUsd: round2(spent),
    runs: recent.length,
    avgPerRunUsd: Math.round(avg * 10000) / 10000,
    basis: scheduled.length >= 3 ? 'programadas' : 'todas',
    monthlyUsdAt60min: round2(avg * RUNS_PER_MONTH.every60min),
    monthlyUsdAt30min: round2(avg * RUNS_PER_MONTH.every30min),
    monthlyUsdAt15min: round2(avg * RUNS_PER_MONTH.every15min),
  }
}
