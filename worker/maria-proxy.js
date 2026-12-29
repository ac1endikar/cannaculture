/**
 * CannaCulture - Proxy serverless seguro para María Sommelier (Gemini).
 *
 * Despliegue (Cloudflare Workers):
 *   npx wrangler deploy worker/maria-proxy.js --name maria-proxy --compatibility-date 2024-09-23
 *   npx wrangler secret put GEMINI_API_KEY --name maria-proxy
 *
 * Petición esperada (POST JSON): { "model": "gemini-3.5-flash-lite", "payload": { ...cuerpo generateContent } }
 * La clave NUNCA llega al navegador: se adjunta aquí desde el secreto GEMINI_API_KEY.
 */

const ALLOWED_ORIGINS = [
  'https://cannacultureapp.com',
  'https://www.cannacultureapp.com',
  'https://ac1endikar.github.io',
  'http://localhost:8000',
  'http://localhost:8080',
  'http://127.0.0.1:8000',
  'http://127.0.0.1:8080'
];

// Allowlist estricta de modelos Gemini permitidos (idéntica a la cascada cliente)
const ALLOWED_MODELS = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-flash-latest'
]);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB para soportar fotografías botánicas en base64
const MAX_CONTENTS_ITEMS = 32;
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function validatePayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'El campo payload debe ser un objeto JSON válido';
  }
  if (!Array.isArray(payload.contents) || payload.contents.length === 0) {
    return 'El payload debe incluir un array contents no vacío';
  }
  if (payload.contents.length > MAX_CONTENTS_ITEMS) {
    return 'Demasiados turnos en payload.contents';
  }
  for (const item of payload.contents) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.parts) || item.parts.length === 0) {
      return 'Cada elemento de contents debe incluir parts no vacío';
    }
    for (const part of item.parts) {
      if (!part || typeof part !== 'object') {
        return 'Cada part en contents debe ser un objeto válido';
      }
      if (part.text !== undefined && typeof part.text !== 'string') {
        return 'El campo part.text debe ser una cadena de texto';
      }
      const inline = part.inline_data || part.inlineData;
      if (inline !== undefined) {
        if (!inline || typeof inline !== 'object') {
          return 'Bloque inline_data inválido';
        }
        const mime = (inline.mime_type || inline.mimeType || '').toLowerCase();
        if (!ALLOWED_IMAGE_MIMES.has(mime)) {
          return `Tipo MIME no permitido: ${mime || 'vacío'} (permitidos: image/jpeg, image/png, image/webp)`;
        }
        if (typeof inline.data !== 'string' || inline.data.length === 0) {
          return 'Imagen inline_data sin datos base64 válidos';
        }
      }
    }
  }
  return null;
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
        return json({ error: 'Origen no autorizado' }, 403, origin);
      }
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== 'POST') {
      return json({ error: 'Método no permitido' }, 405, origin);
    }
    if (!origin || !ALLOWED_ORIGINS.includes(origin)) {
      return json({ error: 'Origen no autorizado' }, 403, origin);
    }
    const contentType = (request.headers.get('Content-Type') || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      return json({ error: 'Content-Type debe ser application/json' }, 415, origin);
    }
    if (!env.GEMINI_API_KEY) {
      return json({ error: 'Proxy sin GEMINI_API_KEY configurada' }, 500, origin);
    }

    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > MAX_BODY_BYTES) {
      return json({ error: 'Payload demasiado grande (máx. 2 MB)' }, 413, origin);
    }

    const raw = await request.text();
    const rawBytes = new TextEncoder().encode(raw).byteLength;
    if (rawBytes > MAX_BODY_BYTES) {
      return json({ error: 'Payload demasiado grande (máx. 2 MB)' }, 413, origin);
    }

    let data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return json({ error: 'JSON inválido' }, 400, origin);
    }

    const { model, payload } = data || {};
    if (typeof model !== 'string' || !ALLOWED_MODELS.has(model) || !payload || typeof payload !== 'object') {
      return json({ error: 'Solicitud inválida: modelo no permitido o payload ausente' }, 400, origin);
    }

    const payloadError = validatePayload(payload);
    if (payloadError) {
      return json({ error: payloadError }, 400, origin);
    }

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

    try {
      const upstream = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': env.GEMINI_API_KEY
        },
        body: JSON.stringify(payload)
      });
      const text = await upstream.text();
      // Se propaga el status real (503/404/429...) para que el cliente haga 'continue' en la cascada
      return new Response(text, {
        status: upstream.status,
        headers: { 'Content-Type': 'application/json', ...corsHeaders(origin) }
      });
    } catch (e) {
      return json({ error: 'Error al contactar con Google', detail: String(e && e.message || e) }, 502, origin);
    }
  }
};
