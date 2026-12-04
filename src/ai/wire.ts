import {customProvider, effectiveKey} from './config'
import {isCustom, type ProviderId} from './types'

export function wireProvider(provider: ProviderId): string {
  return isCustom(provider) ? 'custom' : provider
}

function ascii(value: string): string {
  return /^[ -~]*$/.test(value) ? value : encodeURI(value)
}

export function providerHeaders(provider: ProviderId): Record<string, string> {
  const headers: Record<string, string> = {}

  const key = effectiveKey(provider)
  if (key) headers['X-Ai-Key'] = ascii(key)

  const custom = customProvider(provider)
  if (custom) {
    headers['X-Ai-Base'] = ascii(custom.baseUrl)
    if (custom.registry) headers['X-Ai-Registry'] = ascii(custom.registry)
    if (custom.keyHeader) headers['X-Ai-Key-Header'] = ascii(custom.keyHeader)
    if (custom.headers && Object.keys(custom.headers).length > 0) {
      headers['X-Ai-Headers'] = JSON.stringify(custom.headers)
    }
    if (custom.format === 'anthropic') headers['X-Ai-Format'] = 'anthropic'
  }

  return headers
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

export async function apiError(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '')
  let message = ''
  let code = ''

  try {
    const data = JSON.parse(text) as {
      message?: unknown
      error?: unknown
    }
    if (typeof data.message === 'string') message = data.message
    if (typeof data.error === 'string') code = data.error
    else if (typeof data.error === 'object' && data.error !== null) {
      const nested = data.error as {message?: unknown, code?: unknown}
      if (!message && typeof nested.message === 'string') message = nested.message
      if (typeof nested.code === 'string') code = nested.code
    }
  } catch {
    message = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)
  }

  if (!message) message = `El servidor respondió ${response.status}.`
  return new ApiError(message, response.status, code)
}
