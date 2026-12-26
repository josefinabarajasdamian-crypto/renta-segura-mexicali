// Configuración del motor desde variables de entorno (solo servidor).
import { resolveApifyProfile, type ApifyProfile } from './profiles'
import { DEFAULT_RECOVERY_CONFIG, DEFAULT_SYNC_CONFIG, parseResultsLimitScope, type SyncConfig } from './core'

function intEnv(name: string, fallback: number): number {
  const v = Number(process.env[name])
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback
}

/** Variables obligatorias para el webhook. Si falta alguna se rechaza todo (fail-closed). */
export function missingWebhookConfig(profile: ApifyProfile = resolveApifyProfile()): string[] {
  const required = [
    'GEMINI_API_KEY',
    'NEXT_PUBLIC_SUPABASE_URL',
    'SUPABASE_SERVICE_ROLE_KEY',
  ]
  return [...profile.problems, ...required.filter((k) => !process.env[k])]
}

export function buildSyncConfig(expectedTaskId: string, processingDeadlineMs: number): SyncConfig {
  return {
    ...DEFAULT_SYNC_CONFIG,
    expectedTaskId,
    processingDeadlineMs,
    // Verificado con una corrida de prueba (2 grupos, resultsLimit 3 → 3 resultados por
    // grupo, 6 en total): el actor aplica resultsLimit POR GRUPO. 'total' solo si se pide.
    resultsLimitScope: parseResultsLimitScope(process.env.APIFY_RESULTS_LIMIT_SCOPE),
    backlogAlertThreshold: intEnv('APIFY_BACKLOG_ALERT', DEFAULT_SYNC_CONFIG.backlogAlertThreshold),
    oldestPendingAlertMinutes: intEnv('APIFY_OLDEST_PENDING_ALERT_MIN', DEFAULT_SYNC_CONFIG.oldestPendingAlertMinutes),
    recovery: {
      ...DEFAULT_RECOVERY_CONFIG,
      // Desactivada por defecto: lanzar corridas cuesta dinero; el operador
      // la activa explícitamente tras revisar el consumo.
      enabled: process.env.APIFY_RECOVERY_ENABLED === '1',
      maxRunsPerDay: intEnv('APIFY_RECOVERY_MAX_RUNS_PER_DAY', DEFAULT_RECOVERY_CONFIG.maxRunsPerDay),
      maxConcurrent: intEnv('APIFY_RECOVERY_MAX_CONCURRENT', DEFAULT_RECOVERY_CONFIG.maxConcurrent),
      baseResultsLimit: intEnv('APIFY_RECOVERY_RESULTS_LIMIT', DEFAULT_RECOVERY_CONFIG.baseResultsLimit),
      maxResultsLimit: intEnv('APIFY_RECOVERY_MAX_RESULTS_LIMIT', DEFAULT_RECOVERY_CONFIG.maxResultsLimit),
      maxAttempts: intEnv('APIFY_RECOVERY_MAX_ATTEMPTS', DEFAULT_RECOVERY_CONFIG.maxAttempts),
      maxLookbackHours: intEnv('APIFY_RECOVERY_MAX_LOOKBACK_HOURS', DEFAULT_RECOVERY_CONFIG.maxLookbackHours),
    },
  }
}
