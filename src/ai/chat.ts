import {ensureAdShown} from './ads'
import {activeProvider, chosenModel} from './config'
import type {ChatMessage, ProviderId} from './types'
import {apiError, providerHeaders, wireProvider} from './wire'

export interface StreamOptions {
  messages: ChatMessage[]
  provider?: ProviderId
  model?: string | null
  signal?: AbortSignal
  onDelta?: (chunk: string) => void
  /** Razonamiento del modelo (`reasoning_content` / `reasoning`), aparte de la respuesta. */
  onReasoning?: (chunk: string) => void
}

/**
 * Cómo terminó una respuesta.
 *
 * - `stop`: el modelo dio la respuesta por acabada.
 * - `length`: se quedó sin presupuesto de tokens a mitad de frase.
 * - `cut`: el flujo se cerró sin aviso de fin (red, proxy, proveedor). Para quien la
 *   consume es lo mismo que `length`: hay que pedir que continúe.
 */
export type FinishReason = 'stop' | 'length' | 'cut'

export interface StreamResult {
  text: string
  reasoning: string
  finishReason: FinishReason
}

const isAbort = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'AbortError'

async function readSse(
  response: Response,
  options: StreamOptions
): Promise<StreamResult> {
  const result: StreamResult = {text: '', reasoning: '', finishReason: 'cut'}
  const body = response.body
  if (!body) return result

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finish: string | null = null
  const STALL_MS = 95_000
  let timedOut = false
  let stallTimer: ReturnType<typeof setTimeout> | null = null

  const resetStall = () => {
    if (stallTimer !== null) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => {
      timedOut = true
      void reader.cancel().catch(() => undefined)
    }, STALL_MS)
  }

  const handle = (raw: string): boolean => {
    const line = raw.trim()
    if (!line || !line.startsWith('data:')) return false
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') return true

    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return false
    }

    const chunk = parsed as {
      choices?: Array<{
        delta?: {content?: unknown, reasoning_content?: unknown, reasoning?: unknown}
        finish_reason?: unknown
      }>
      error?: {message?: unknown} | string
    }

    if (chunk.error) {
      const message = typeof chunk.error === 'string'
        ? chunk.error
        : typeof chunk.error.message === 'string'
          ? chunk.error.message
          : ''
      throw new Error(message || 'El proveedor cortó la respuesta.')
    }

    const choice = chunk.choices?.[0]
    const delta = choice?.delta
    const thought = typeof delta?.reasoning_content === 'string'
      ? delta.reasoning_content
      : typeof delta?.reasoning === 'string' ? delta.reasoning : ''
    if (thought) {
      result.reasoning += thought
      options.onReasoning?.(thought)
    }

    const content = delta?.content
    if (typeof content === 'string' && content) {
      result.text += content
      options.onDelta?.(content)
    }

    if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
      finish = choice.finish_reason
    }
    return false
  }

  let sawDone = false
  resetStall()
  try {
    outer: for (;;) {
      const {done, value} = await reader.read()
      if (done) break
      resetStall()
      buffer += decoder.decode(value, {stream: true})

      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const raw of lines) {
        if (handle(raw)) {
          sawDone = true
          break outer
        }
      }
    }
    if (!sawDone && buffer.trim()) sawDone = handle(buffer)
    if (timedOut && !result.text && !result.reasoning) {
      throw new Error('El proveedor tardó demasiado sin responder. Reintenta o cambia de modelo.')
    }
  } catch (error) {
    if (isAbort(error) || options.signal?.aborted) throw error
    // Error de red o corte por inactividad a mitad de respuesta: rescatamos lo recibido
    // para que el asistente pueda continuar automáticamente sin perder lo ya generado.
    if (!result.text && !result.reasoning) throw error
    return {...result, finishReason: 'cut'}
  } finally {
    if (stallTimer !== null) clearTimeout(stallTimer)
    reader.releaseLock?.()
  }

  const reason: string | null = finish
  if (timedOut) {
    result.finishReason = 'cut'
  } else if (reason === 'length' || reason === 'max_tokens') {
    result.finishReason = 'length'
  } else if (reason !== null || sawDone) {
    result.finishReason = 'stop'
  } else {
    result.finishReason = 'cut'
  }
  return result
}

/** Igual que `streamChat`, pero informa de cómo terminó y del razonamiento aparte. */
export async function streamChatDetailed(options: StreamOptions): Promise<StreamResult> {
  const provider = options.provider ?? activeProvider()
  const model = options.model ?? chosenModel(provider)

  const send = (): Promise<Response> =>
    fetch('/api/ai-chat', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...providerHeaders(provider),
      },
      body: JSON.stringify({
        provider: wireProvider(provider),
        model,
        messages: options.messages,
        stream: true,
      }),
      signal: options.signal,
    })

  if (provider === 'freepi') {
    void ensureAdShown(options.signal)
  }

  let response = await send()

  if (response.status === 403 && provider === 'freepi') {
    const detail = await response.clone().text().catch(() => '')
    if (/ads_required|ads aren't displaying|ads aren't shown|freepi_ads/i.test(detail)) {
      if (await ensureAdShown(options.signal, true)) {
        response = await send()
      }
    }
  }

  // free-pi devuelve 409 cuando sus cuatro sesiones están ocupadas; el servidor ya pidió
  // un hueco nuevo, así que un reintento tras una pausa corta suele bastar.
  if (response.status === 409 && provider === 'freepi') {
    await new Promise(resolve => setTimeout(resolve, 1500))
    if (!options.signal?.aborted) response = await send()
  }

  if (!response.ok) throw await apiError(response)

  const type = response.headers.get('content-type') ?? ''
  if (!type.includes('text/event-stream')) {
    const data = (await response.json()) as {
      choices?: Array<{
        message?: {content?: unknown, reasoning_content?: unknown}
        finish_reason?: unknown
      }>
    }
    const choice = data.choices?.[0]
    const content = choice?.message?.content
    const text = typeof content === 'string' ? content : ''
    const reasoning = typeof choice?.message?.reasoning_content === 'string'
      ? choice.message.reasoning_content
      : ''
    if (reasoning) options.onReasoning?.(reasoning)
    if (text) options.onDelta?.(text)
    return {
      text,
      reasoning,
      finishReason: choice?.finish_reason === 'length' ? 'length' : 'stop',
    }
  }

  return readSse(response, options)
}

export async function streamChat(options: StreamOptions): Promise<string> {
  const result = await streamChatDetailed(options)
  // Un modelo que solo razona y no llega a contestar al menos deja ver lo que pensó.
  return result.text || result.reasoning
}
