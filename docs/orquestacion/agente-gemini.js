// Código del nodo "Agente Gemini" (n8n Code node, "Run Once for All Items").
// Requiere en n8n: NODE_FUNCTION_ALLOW_BUILTIN=crypto y variables de entorno
// GITHUB_TOKEN (fine-grained, solo este repo: Contents + Pull requests
// escritura), GEMINI_API_KEY, GITHUB_WEBHOOK_SECRET, BOT_REPO
// (owner/repo), BOT_OWNER (único usuario que puede disparar), GEMINI_MODEL.
const crypto = require('crypto')
const env = $env
const http = (opts) => this.helpers.httpRequest({ json: true, ...opts })
const gh = (method, path, body) =>
  http({
    method,
    url: `https://api.github.com/repos/${env.BOT_REPO}${path}`,
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body,
  })

const MAX_FILES = 3
const MAX_BYTES = 40_000
const MAX_OPEN_BOT_PRS = 3
const ALLOW = ['components/', 'app/', 'lib/']
const DENY = [
  'app/api/', 'middleware.ts', 'lib/admin.ts', 'lib/auth.ts', 'lib/supabase-admin.ts',
  'supabase/', '.github/', 'package.json', 'pnpm-lock.yaml', 'next.config', '.env', 'docs/',
]
const pathOk = (p) =>
  /^[\w./\[\]-]+$/.test(p) && !p.includes('..') &&
  ALLOW.some((a) => p.startsWith(a)) && !DENY.some((d) => p.startsWith(d) || p.includes(d))

const item = $input.first().json
// La firma se calcula sobre los bytes exactos que mandó GitHub (opción
// "Raw Body" del Webhook); re-serializar el JSON rompería la verificación.
let raw
try { raw = (await this.helpers.getBinaryDataBuffer(0, 'data')).toString('utf8') } catch { raw = item.rawBody }
if (!raw) return [{ json: { ignored: 'sin cuerpo crudo' } }]
const sig = item.headers?.['x-hub-signature-256'] ?? ''
const expected = 'sha256=' + crypto.createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(raw).digest('hex')
const a = Buffer.from(sig)
const b = Buffer.from(expected)
if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return [{ json: { ignored: 'firma inválida' } }]

const ev = item.body
if (ev.action !== 'labeled' || ev.label?.name !== 'auto-ok') return [{ json: { ignored: 'no es auto-ok' } }]
if (ev.repository?.full_name !== env.BOT_REPO) return [{ json: { ignored: 'repo distinto' } }]
if (ev.sender?.login !== env.BOT_OWNER) return [{ json: { ignored: 'solo el propietario puede disparar' } }]

const issue = ev.issue
const m = /^\s*Archivos:\s*(.+)$/im.exec(issue.body ?? '')
const files = m ? m[1].split(',').map((s) => s.trim()).filter(Boolean) : []
if (files.length === 0 || files.length > MAX_FILES || !files.every(pathOk)) {
  await gh('POST', `/issues/${issue.number}/comments`, {
    body: `No puedo trabajar este issue: indica en una línea \`Archivos: ruta1, ruta2\` (máx. ${MAX_FILES}) dentro de components/, app/ (sin app/api) o lib/ (sin auth/admin).\n\n---\n_Bot de desarrollo_`,
  })
  return [{ json: { rejected: 'archivos no permitidos', files } }]
}

const open = await gh('GET', '/pulls?state=open&per_page=100')
if (open.filter((p) => p.head.ref.startsWith('bot/')).length >= MAX_OPEN_BOT_PRS)
  return [{ json: { ignored: 'tope de PRs del bot alcanzado' } }]

const base = await gh('GET', '/git/ref/heads/main')
const current = []
for (const p of files) {
  const f = await gh('GET', `/contents/${p}?ref=main`)
  const content = Buffer.from(f.content, 'base64').toString('utf8')
  if (Buffer.byteLength(content) > MAX_BYTES) return [{ json: { rejected: `${p} es demasiado grande` } }]
  current.push({ path: p, sha: f.sha, content })
}

const prompt = `Eres un desarrollador senior de una app Next.js 16 + Supabase en español. Implementa SOLO lo que pide el issue, con el cambio mínimo, sin tocar nada fuera de los archivos dados, sin agregar dependencias y sin inventar claves ni secretos.\n\nIssue #${issue.number}: ${issue.title}\n${issue.body}\n\nArchivos actuales:\n${current.map((c) => `### ${c.path}\n${c.content}`).join('\n\n')}\n\nResponde JSON: {"summary": string, "files": [{"path": string, "content": string (archivo completo)}]}`
const g = await http({
  method: 'POST',
  url: `https://generativelanguage.googleapis.com/v1beta/models/${env.GEMINI_MODEL || 'gemini-2.5-pro'}:generateContent`,
  headers: { 'x-goog-api-key': env.GEMINI_API_KEY },
  body: { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json', temperature: 0.2 } },
})
let out
try { out = JSON.parse(g.candidates[0].content.parts[0].text) } catch { return [{ json: { failed: 'respuesta de Gemini no es JSON' } }] }

const byPath = new Map(current.map((c) => [c.path, c]))
const changed = (out.files ?? []).filter((f) => byPath.has(f.path) && typeof f.content === 'string' && f.content !== byPath.get(f.path).content)
const bad = (out.files ?? []).some((f) => !byPath.has(f.path))
const truncated = changed.some((f) => f.content.length < byPath.get(f.path).content.length * 0.5)
if (changed.length === 0 || bad || truncated) return [{ json: { failed: 'cambio vacío, fuera de alcance o sospechosamente recortado' } }]

const branch = `bot/issue-${issue.number}`
await gh('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: base.object.sha })
for (const f of changed) {
  await gh('PUT', `/contents/${f.path}`, {
    message: `Issue #${issue.number}: ${issue.title}`,
    content: Buffer.from(f.content).toString('base64'),
    sha: byPath.get(f.path).sha,
    branch,
  })
}
const pr = await gh('POST', '/pulls', {
  title: `[bot] ${issue.title}`,
  head: branch,
  base: 'main',
  draft: true,
  body: `Closes #${issue.number}\n\n${out.summary ?? ''}\n\nGenerado automáticamente por Gemini vía n8n. **Revisión humana obligatoria**: el CI debe pasar y no se fusiona solo.\n\n---\n_Bot de desarrollo_`,
})
return [{ json: { pr: pr.html_url, files: changed.map((f) => f.path) } }]
