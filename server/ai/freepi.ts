/**
 * Integración con free-pi (`https://api.freepi.ai`):
 * - `x-session-id`: UUIDv5 estable derivado de la credencial (evita `409 concurrent_session`)
 * - `x-client-version`: sincronizado contra `/client-version` (evita `426 upgrade_required`)
 * - Catálogo desde `/client-version` (porque `/v1/models` responde 404)
 * - Respaldo de `reasoning_content` cuando `content` llega vacío en streaming o JSON
 */

const DEFAULT_CLIENT_VERSION = '0.6.21'
export const FREEPI_ROOT = 'https://api.freepi.ai'
const VERSION_TTL_MS = 30 * 60_000

const sessionCache = new Map<string, string>()

let clientVersion = DEFAULT_CLIENT_VERSION
let versionAt = 0
let versionKnown = false

export function isFreePi(url: string): boolean {
  try {
    return new URL(url).hostname === 'api.freepi.ai'
  } catch {
    return url.startsWith(FREEPI_ROOT)
  }
}

export async function sessionIdFor(key: string | null): Promise<string> {
  const seed = key?.trim() || `freepi:anon:${new Date().toISOString().slice(0, 10)}`
  const cached = sessionCache.get(seed)
  if (cached !== undefined) {
    return cached
  }

  const digest = await crypto.subtle.digest(
    'SHA-1',
    new TextEncoder().encode(`freepi:${seed}`)
  )
  const bytes = new Uint8Array(digest)
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80

  const hex = Array.from(bytes.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('')
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
  sessionCache.set(seed, id)
  return id
}

export function resetSession(key: string | null): void {
  sessionCache.delete(key?.trim() || `freepi:anon:${new Date().toISOString().slice(0, 10)}`)
}

function versionOff(): boolean {
  const value = clientVersion.trim().toLowerCase()
  return value === '' || value === '-' || value === 'none' || value === 'sin'
}

function comparesLower(a: string, b: string): boolean {
  if (!a || !b) {
    return false
  }
  const left = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const right = b.split('.').map(part => Number.parseInt(part, 10) || 0)
  const length = Math.max(left.length, right.length)
  for (let i = 0; i < length; i += 1) {
    const x = left[i] ?? 0
    const y = right[i] ?? 0
    if (x !== y) {
      return x < y
    }
  }
  return false
}

async function readClientVersions(key: string | null): Promise<{min: string, latest: string} | null> {
  const headers: Record<string, string> = {Accept: 'application/json'}
  if (key) {
    headers.Authorization = `Bearer ${key}`
  }
  if (clientVersion) {
    headers['x-client-version'] = clientVersion
  }

  try {
    const response = await fetch(`${FREEPI_ROOT}/client-version`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      return null
    }
    const payload = (await response.json()) as Record<string, unknown>
    const latest = typeof payload.latest === 'string' ? payload.latest.trim() : ''
    const min = typeof payload.min === 'string' ? payload.min.trim() : ''
    if (!latest && !min) {
      return null
    }
    return {min, latest}
  } catch {
    return null
  }
}

export async function ensureClientVersion(key: string | null, force = false): Promise<string> {
  if (versionOff()) {
    return clientVersion
  }
  if (!force && versionKnown && Date.now() - versionAt < VERSION_TTL_MS) {
    return clientVersion
  }

  const seen = await readClientVersions(key)
  versionAt = Date.now()
  if (!seen) {
    return clientVersion
  }

  versionKnown = true
  const wanted = seen.latest || seen.min
  if (wanted && comparesLower(clientVersion, wanted)) {
    clientVersion = wanted
  }
  return clientVersion
}

export function dropClientVersion(): void {
  clientVersion = ''
  versionKnown = true
  versionAt = Date.now()
}

export async function freepiHeaders(key: string | null): Promise<Record<string, string>> {
  const headers: Record<string, string> = {'x-session-id': await sessionIdFor(key)}
  if (clientVersion && !['-', 'none', 'sin'].includes(clientVersion.toLowerCase())) {
    headers['x-client-version'] = clientVersion
  }
  return headers
}

export interface FreePiModelInfo {
  id: string
  name: string
  free: boolean
  vision: boolean
}

export interface FreePiCatalog {
  models: FreePiModelInfo[]
  clientVersion: string
}

export async function freepiCatalog(key: string | null): Promise<FreePiCatalog | null> {
  const headers: Record<string, string> = {Accept: 'application/json'}
  if (key) {
    headers.Authorization = `Bearer ${key}`
  }
  if (clientVersion) {
    headers['x-client-version'] = clientVersion
  }

  try {
    const response = await fetch(`${FREEPI_ROOT}/client-version`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      return null
    }
    const payload = (await response.json()) as Record<string, unknown>

    const latest = typeof payload.latest === 'string' ? payload.latest.trim() : ''
    const min = typeof payload.min === 'string' ? payload.min.trim() : ''
    versionAt = Date.now()
    versionKnown = Boolean(latest || min)
    if (!versionOff()) {
      const wanted = latest || min
      if (wanted && comparesLower(clientVersion, wanted)) {
        clientVersion = wanted
      }
    }

    const raw = Array.isArray(payload.models) ? payload.models : []
    const models = raw
      .map((entry): FreePiModelInfo => {
        if (typeof entry === 'string') {
          return {id: entry, name: entry, free: false, vision: false}
        }
        const model = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
        const id = typeof model.id === 'string' ? model.id : ''
        const label = typeof model.name === 'string' ? model.name : id
        const input = Array.isArray(model.input) ? model.input : []
        return {
          id,
          name: label,
          free: model.free === true || model.usage === 0,
          vision: input.includes('image') || model.vision === true,
        }
      })
      .filter(model => model.id !== '')

    return {models, clientVersion}
  } catch {
    return null
  }
}

export function replyText(message: Record<string, unknown>): string {
  const content = message.content
  if (typeof content === 'string' && content.trim()) {
    return content
  }
  const reasoning = message.reasoning_content
  if (typeof reasoning === 'string' && reasoning.trim()) {
    return reasoning
  }
  return typeof content === 'string' ? content : ''
}

export function pipeFreePiStream(upstream: Response): Response {
  const body = upstream.body
  const encoder = new TextEncoder()
  let pingTimer: ReturnType<typeof setInterval> | null = null

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false
      const write = (line: string) => {
        if (closed) return
        try {
          controller.enqueue(encoder.encode(line))
        } catch {
          closed = true
        }
      }

      if (!body) {
        controller.close()
        return
      }

      /*
       * Latido SSE. Los modelos de razonamiento pueden pasar mucho rato sin emitir nada
       * visible, y un proxy (Cloudflare, el navegador) que no ve bytes durante ~100 s da
       * la conexión por muerta y la corta: es la respuesta que «se detiene» a medias.
       * Un comentario SSE (`: ping`) mantiene viva la conexión y los lectores lo ignoran.
       */
      pingTimer = setInterval(() => write(': ping\n\n'), 15_000)

      const reader = body.getReader()
      const decoder = new TextDecoder()
      let pending = ''
      let done = false

      const handle = (line: string): void => {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) {
          write(`${line}\n`)
          return
        }

        const payload = trimmed.slice(5).trim()
        if (payload === '[DONE]') {
          done = true
          return
        }
        if (!payload) {
          write(`${line}\n`)
          return
        }

        // El razonamiento (`reasoning_content`) se reenvía tal cual: el cliente lo
        // muestra aparte, plegado, y no lo mezcla con la respuesta.
        write(`data: ${payload}\n\n`)
      }

      try {
        for (;;) {
          const {done: finished, value} = await reader.read()
          if (finished) {
            break
          }
          pending += decoder.decode(value, {stream: true})
          const cut = pending.lastIndexOf('\n')
          if (cut === -1) {
            continue
          }
          const whole = pending.slice(0, cut + 1)
          pending = pending.slice(cut + 1)
          for (const line of whole.split('\n')) {
            if (line.trim()) {
              handle(line)
            }
          }
        }
        if (pending.trim()) {
          handle(pending)
        }

        if (done) {
          write('data: [DONE]\n\n')
        }
      } catch {
        // Corte del proveedor: se cierra limpio y el cliente pide que continúe.
      } finally {
        if (pingTimer !== null) clearInterval(pingTimer)
        pingTimer = null
        if (!closed) {
          closed = true
          try {
            controller.close()
          } catch {
            // Ya cerrado
          }
        }
      }
    },
    cancel() {
      if (pingTimer !== null) clearInterval(pingTimer)
      pingTimer = null
      void body?.cancel().catch(() => undefined)
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}
