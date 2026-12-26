// Umbral para avisar "grupo sin extracción exitosa reciente" en el panel.
//
// Defecto RS-007: el umbral estaba fijo en 45 min (pensado para el perfil de
// cada 15 min). Con el Schedule cada 60 min, el último éxito tiene hasta ~60
// min de antigüedad entre corridas y el panel mostraba una falsa alarma de
// hueco desde el minuto :45 de cada hora, aunque el punto de control estaba
// al día. El hueco real lo detecta `needs_recovery` (el checkpoint efectivo);
// este umbral solo cubre "el Schedule dejó de correr".

const MIN = 60_000
export const DEFAULT_GAP_WARNING_MS = 45 * MIN
const MAX_GAP_WARNING_MS = 6 * 60 * MIN
const MARGIN_MS = 10 * MIN
const FACTOR = 1.5

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/**
 * Umbral = 1.5 × el intervalo habitual entre corridas programadas + 10 min,
 * entre 45 min y 6 h. Cada hora → 100 min; cada 15 min → 45 min. Sin
 * suficientes corridas programadas, 45 min.
 *
 * Si se conoce el intervalo configurado en el Schedule se usa ese, sin el
 * tope de 6 h: con una corrida cada 8 h el tope daba falsas alarmas.
 */
export function gapWarningMs(
  runs: ReadonlyArray<{ run_kind: string; started_at: string }>,
  intervalMinutes?: number | null,
): number {
  if (intervalMinutes && intervalMinutes > 0) {
    return Math.max(DEFAULT_GAP_WARNING_MS, FACTOR * intervalMinutes * MIN + MARGIN_MS)
  }
  const starts = runs
    .filter((r) => r.run_kind === 'scheduled')
    .map((r) => new Date(r.started_at).getTime())
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)
  const gaps = starts.slice(1).map((t, i) => t - starts[i]).filter((g) => g > 0)
  if (gaps.length < 2) return DEFAULT_GAP_WARNING_MS
  const threshold = FACTOR * median(gaps) + MARGIN_MS
  return Math.min(MAX_GAP_WARNING_MS, Math.max(DEFAULT_GAP_WARNING_MS, threshold))
}

/** Un grupo tiene "hueco o sin extracción reciente" si necesita recuperación o su último éxito supera el umbral. */
export function isGapGroup(
  group: { needs_recovery: boolean; last_success_at: string | null },
  thresholdMs: number,
  now: number = Date.now(),
): boolean {
  if (group.needs_recovery || !group.last_success_at) return true
  const last = new Date(group.last_success_at).getTime()
  return !Number.isFinite(last) || now - last > thresholdMs
}
