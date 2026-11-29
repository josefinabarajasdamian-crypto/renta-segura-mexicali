# Desarrollo asistido con n8n + Gemini

Flujo: issue con etiqueta `auto-ok` → webhook firmado → n8n → Gemini → rama `bot/issue-N` → **PR en borrador**. Nunca se fusiona solo.

## Barreras (en el código del nodo)
- Firma HMAC de GitHub verificada en tiempo constante; solo `BOT_OWNER` puede disparar y solo en `BOT_REPO`.
- Máx. 3 archivos y 40 KB cada uno, declarados en el issue (`Archivos: a, b`).
- Solo `components/`, `app/` y `lib/`. Prohibido: `app/api/`, `middleware.ts`, `lib/auth.ts`, `lib/admin.ts`, `lib/supabase-admin.ts`, `supabase/`, `.github/`, `package.json`, lockfile, `next.config*`, `.env*`, `docs/`.
- Si Gemini toca otro archivo o devuelve uno recortado a menos de la mitad, se descarta.
- Máx. 3 PRs del bot abiertos a la vez.
- Sin acceso a Supabase, Vercel ni Apify: el token de GitHub es fine-grained, solo este repo.

## Instalación
1. n8n: variables de entorno `NODE_FUNCTION_ALLOW_BUILTIN=crypto`, `GITHUB_TOKEN`, `GEMINI_API_KEY`, `GITHUB_WEBHOOK_SECRET`, `BOT_REPO=josefinabarajasdamian-crypto/renta-segura-mexicali`, `BOT_OWNER=<tu usuario de GitHub>`, opcional `GEMINI_MODEL`. (En n8n Cloud no se pueden definir variables ni permitir `crypto`: usa self-hosted.)
2. Importa `n8n-workflow.json` y activa el workflow.
3. GitHub → Settings → Webhooks: URL de producción del Webhook, `application/json`, secreto = `GITHUB_WEBHOOK_SECRET`, evento solo **Issues**.
4. Crea la etiqueta `auto-ok`.
5. Branch protection en `main`: CI obligatorio y 1 aprobación.

## Límites conocidos
- Gemini devuelve el archivo completo: sirve para cambios pequeños, no para refactors.
- Probado con GitHub y Gemini simulados; no se ha ejecutado en un n8n real.
- El SQL y las rutas de API siguen siendo manuales.
