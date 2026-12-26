import { createServerClient } from '@supabase/ssr'
import { cookies } from 'next/headers'
import { NextResponse } from 'next/server'

export const runtime = 'edge'

const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite'

// Menor que el límite de respuesta inicial de Edge (25 s): si Gemini se cuelga,
// el usuario recibe un error claro y no un corte de la plataforma.
const GEMINI_TIMEOUT_MS = 20_000

const EXTRACTION_PROMPT = `Analiza esta captura de pantalla de un grupo de Facebook de renta de inmuebles en Mexicali, Baja California.
Extrae la información y responde ÚNICAMENTE con un objeto JSON estricto (sin markdown, sin texto extra) con esta estructura exacta:
{
  "titulo": string | null,
  "precio": number | null,
  "zona": string | null,
  "clima": string | null,
  "recamaras": number | null,
  "banos": number | null,
  "mascotas": boolean,
  "serviciosIncluidos": string[],
  "telefono": string | null,
  "descripcion": string | null
}

Reglas:
- "precio" es solo el número en pesos mexicanos, sin símbolos ni comas.
- "zona" debe ser la colonia o fraccionamiento de Mexicali mencionado (ej: UABC Central, Palaco, Prohogar, Villafontana, San Pedro).
- "clima" describe el equipo de refrigeración mencionado (minisplit, aire central, toneladas, etc.), o null si no se menciona.
- "serviciosIncluidos" es un arreglo de strings cortos (ej: ["Agua", "Internet", "Gas"]).
- "telefono" es el número de WhatsApp o celular visible en la imagen, o null si no aparece.
- Si algún dato no aparece en la imagen, usa null (o false para mascotas, o [] para serviciosIncluidos).
- Si la imagen no contiene ninguna publicación de renta reconocible, responde con todos los campos en null/false/[].`

interface GeminiResponse {
  candidates?: {
    content?: {
      parts?: { text?: string }[]
    }
  }[]
  error?: { message?: string }
}

export async function POST(req: Request) {
  // /importar ya requiere sesión a nivel de página (middleware), pero eso
  // no protege esta ruta si alguien la llama directo — sin esto, cualquiera
  // (sin cuenta siquiera) podía gastar la cuota de Gemini, la misma que
  // comparte el pipeline de Facebook.
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  if (!supabaseUrl || !supabaseAnonKey) {
    return NextResponse.json({ error: 'Supabase no está configurado.' }, { status: 500 })
  }

  const cookieStore = await cookies()
  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll()
      },
      setAll() {
        // Solo leemos la sesión para verificar quién llama.
      },
    },
  })

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) {
    return NextResponse.json({ error: 'No autorizado' }, { status: 401 })
  }

  let imageBase64: string | undefined

  try {
    const body = await req.json()
    imageBase64 = body?.imageBase64
  } catch {
    return NextResponse.json({ error: 'Cuerpo de la solicitud inválido' }, { status: 400 })
  }

  if (!imageBase64 || typeof imageBase64 !== 'string') {
    return NextResponse.json({ error: 'No se proporcionó ninguna imagen' }, { status: 400 })
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) {
    return NextResponse.json(
      {
        error:
          'Falta configurar GEMINI_API_KEY en las variables de entorno del proyecto (Vercel → Settings → Environment Variables).',
      },
      { status: 500 },
    )
  }

  const base64Data = imageBase64.includes(',') ? imageBase64.split(',')[1] : imageBase64
  const mimeMatch = imageBase64.match(/^data:(image\/[a-zA-Z+]+);base64,/)
  const mimeType = mimeMatch?.[1] ?? 'image/jpeg'

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: 'POST',
        // La clave va en cabecera: en la URL puede acabar en registros.
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        body: JSON.stringify({
          contents: [
            {
              parts: [
                { text: EXTRACTION_PROMPT },
                { inline_data: { mime_type: mimeType, data: base64Data } },
              ],
            },
          ],
          generationConfig: {
            response_mime_type: 'application/json',
            temperature: 0.1,
            maxOutputTokens: 500,
          },
        }),
      },
    )

    const data: GeminiResponse = await response.json()

    if (!response.ok) {
      console.error('Gemini rechazó la imagen:', response.status, data.error?.message)
      // Un 401/403 de Gemini es un fallo de configuración nuestro, no de la
      // sesión del usuario: no se reenvía tal cual.
      return response.status === 429
        ? NextResponse.json({ error: 'Se alcanzó el límite de análisis. Intenta de nuevo en un minuto.' }, { status: 429 })
        : NextResponse.json({ error: 'El servicio de análisis rechazó la imagen. Intenta con otra.' }, { status: 502 })
    }

    const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text
    if (!rawText) {
      return NextResponse.json(
        { error: 'La IA no devolvió contenido. Intenta con otra imagen.' },
        { status: 502 },
      )
    }

    const extractedData = JSON.parse(rawText)

    return NextResponse.json({ success: true, data: extractedData })
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      return NextResponse.json({ error: 'El análisis tardó demasiado. Intenta de nuevo.' }, { status: 504 })
    }
    console.error('Error al procesar la imagen con Gemini:', error)
    return NextResponse.json(
      { error: 'No se pudo analizar la imagen. Intenta de nuevo en unos segundos.' },
      { status: 500 },
    )
  }
}
