// Perfil de cuenta de Apify (solo servidor). Sin dependencias, para poder
// probarlo con `node --test`.
//
// - 'principal': las variables de siempre (APIFY_TOKEN, APIFY_TASK_ID,
//   APIFY_WEBHOOK_SECRET). Es el valor por defecto: sin tocar nada, el
//   sistema se comporta igual que antes.
// - 'alterna': APIFY_ALT_*. Exige registrar la referencia de la autorización
//   escrita de Apify, porque sus términos (4.3) no permiten varias cuentas
//   personales sin ella.
//
// Solo hay un perfil activo a la vez y el cambio es manual. A propósito NO
// existe conmutación automática (ni por error ni por crédito agotado), y un
// perfil mal configurado se rechaza en vez de caer al otro.

export type Env = Record<string, string | undefined>
export type ApifyProfileId = 'principal' | 'alterna'

export interface ApifyProfile {
  id: ApifyProfileId | null
  token: string
  taskId: string
  webhookSecret: string
  /** Motivos por los que el perfil no se puede usar (nombres, nunca valores). */
  problems: string[]
  ready: boolean
}

const VARS = {
  principal: { token: 'APIFY_TOKEN', taskId: 'APIFY_TASK_ID', webhookSecret: 'APIFY_WEBHOOK_SECRET' },
  alterna: { token: 'APIFY_ALT_TOKEN', taskId: 'APIFY_ALT_TASK_ID', webhookSecret: 'APIFY_ALT_WEBHOOK_SECRET' },
} as const

const val = (env: Env, name: string) => env[name]?.trim() ?? ''

export function resolveApifyProfile(env: Env = process.env): ApifyProfile {
  const requested = val(env, 'APIFY_ACTIVE_PROFILE') || 'principal'
  const blocked = (id: ApifyProfileId | null, problems: string[]): ApifyProfile => ({
    id,
    token: '',
    taskId: '',
    webhookSecret: '',
    problems,
    ready: false,
  })
  if (requested !== 'principal' && requested !== 'alterna') {
    return blocked(null, ['APIFY_ACTIVE_PROFILE debe ser "principal" o "alterna"'])
  }
  // Sin autorización no se expone ninguna credencial de la cuenta alterna.
  if (requested === 'alterna' && !val(env, 'APIFY_ALT_AUTHORIZATION_REF')) {
    return blocked('alterna', ['APIFY_ALT_AUTHORIZATION_REF (falta la autorización escrita de Apify)'])
  }
  const names = VARS[requested]
  const token = val(env, names.token)
  const taskId = val(env, names.taskId)
  const webhookSecret = val(env, names.webhookSecret)
  const problems: string[] = [
    ...(token ? [] : [names.token]),
    ...(taskId ? [] : [names.taskId]),
    ...(webhookSecret ? [] : [names.webhookSecret]),
  ]
  // Credenciales copiadas del perfil principal: la "alterna" operaría en
  // silencio sobre la cuenta original.
  if (requested === 'alterna') {
    if (token && token === val(env, 'APIFY_TOKEN')) problems.push('APIFY_ALT_TOKEN es igual a APIFY_TOKEN')
    if (webhookSecret && webhookSecret === val(env, 'APIFY_WEBHOOK_SECRET')) {
      problems.push('APIFY_ALT_WEBHOOK_SECRET es igual a APIFY_WEBHOOK_SECRET')
    }
  }
  if (requested === 'alterna' && problems.length > 0) return blocked('alterna', problems)
  return { id: requested, token, taskId, webhookSecret, problems, ready: problems.length === 0 }
}
