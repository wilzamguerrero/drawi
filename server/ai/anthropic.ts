/**
 * Traducción entre formato OpenAI (incluyendo mensajes multimodales con imágenes) y Anthropic `/messages`.
 */

import type {ChatMessage, MessagePart} from './types.js'

// 8192 lo admiten todos los Claude actuales; con 4096 las escenas grandes se cortaban.
const MAX_TOKENS = 8192

type AnthropicBlock =
  | {type: 'text', text: string}
  | {type: 'image', source: {type: 'base64', media_type: string, data: string} | {type: 'url', url: string}}

function extractTextOnly(content: string | MessagePart[]): string {
  if (typeof content === 'string') {
    return content
  }
  return content
    .filter((p): p is {type: 'text', text: string} => p.type === 'text' && typeof p.text === 'string')
    .map(p => p.text)
    .join('\n')
}

function toAnthropicContent(content: string | MessagePart[]): string | AnthropicBlock[] {
  if (typeof content === 'string') {
    return content
  }
  const blocks: AnthropicBlock[] = []
  for (const part of content) {
    if (part.type === 'text' && part.text.trim()) {
      blocks.push({type: 'text', text: part.text})
    } else if (part.type === 'image_url') {
      const url = part.image_url.url
      const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(url)
      if (match?.[1] && match[2]) {
        const mediaType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase()
        blocks.push({
          type: 'image',
          source: {type: 'base64', media_type: mediaType, data: match[2]},
        })
      } else if (/^https:\/\//i.test(url)) {
        blocks.push({type: 'image', source: {type: 'url', url}})
      }
    }
  }
  return blocks
}

function hasContent(c: string | AnthropicBlock[]): boolean {
  return typeof c === 'string' ? c.trim().length > 0 : c.length > 0
}

function mergeTurnContent(
  prev: string | AnthropicBlock[],
  next: string | AnthropicBlock[]
): string | AnthropicBlock[] {
  const toBlocks = (c: string | AnthropicBlock[]): AnthropicBlock[] =>
    typeof c === 'string' ? (c.trim() ? [{type: 'text', text: c}] : []) : c
  if (typeof prev === 'string' && typeof next === 'string') {
    return `${prev}\n\n${next}`
  }
  return [...toBlocks(prev), ...toBlocks(next)]
}

export function toAnthropicBody(
  model: string,
  messages: readonly ChatMessage[],
  stream: boolean
): Record<string, unknown> {
  const system: string[] = []
  const turns: Array<{role: 'user' | 'assistant', content: string | AnthropicBlock[]}> = []

  for (const message of messages) {
    if (message.role === 'system') {
      const txt = extractTextOnly(message.content)
      if (txt.trim()) {
        system.push(txt)
      }
      continue
    }
    const content = toAnthropicContent(message.content)
    if (!hasContent(content)) {
      continue
    }
    const last = turns[turns.length - 1]
    if (last && last.role === message.role) {
      last.content = mergeTurnContent(last.content, content)
      continue
    }
    turns.push({role: message.role, content})
  }

  while (turns.length > 0 && turns[0]?.role === 'assistant') {
    turns.shift()
  }

  return {
    model,
    max_tokens: MAX_TOKENS,
    messages: turns,
    ...(system.length > 0 ? {system: system.join('\n\n')} : {}),
    ...(stream ? {stream: true} : {}),
  }
}

const STOP: Record<string, string> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
}

export function fromAnthropicReply(raw: unknown): Record<string, unknown> {
  const data = (typeof raw === 'object' && raw !== null ? raw : {}) as {
    id?: unknown
    model?: unknown
    content?: unknown
    stop_reason?: unknown
    usage?: {input_tokens?: unknown, output_tokens?: unknown}
  }

  let text = ''
  if (Array.isArray(data.content)) {
    for (const block of data.content) {
      const piece = block as {type?: unknown, text?: unknown}
      if (piece.type === 'text' && typeof piece.text === 'string') {
        text += piece.text
      }
    }
  }

  const input = typeof data.usage?.input_tokens === 'number' ? data.usage.input_tokens : 0
  const output = typeof data.usage?.output_tokens === 'number' ? data.usage.output_tokens : 0
  const reason = typeof data.stop_reason === 'string' ? STOP[data.stop_reason] ?? 'stop' : 'stop'

  return {
    id: typeof data.id === 'string' ? data.id : '',
    object: 'chat.completion',
    model: typeof data.model === 'string' ? data.model : '',
    choices: [{index: 0, message: {role: 'assistant', content: text}, finish_reason: reason}],
    usage: {prompt_tokens: input, completion_tokens: output, total_tokens: input + output},
  }
}

export function pipeAnthropicStream(upstream: Response): Response {
  const body = upstream.body
  const encoder = new TextEncoder()

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (chunk: Record<string, unknown>): void => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      }
      const text = (piece: string): void => {
        send({object: 'chat.completion.chunk', choices: [{index: 0, delta: {content: piece}}]})
      }
      const done = (): void => {
        controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      }

      if (!body) {
        done()
        controller.close()
        return
      }

      const reader = body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let closed = false

      try {
        for (;;) {
          const {done: finished, value} = await reader.read()
          if (finished) {
            break
          }
          buffer += decoder.decode(value, {stream: true})

          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''

          for (const raw of lines) {
            const line = raw.trim()
            if (!line.startsWith('data:')) {
              continue
            }

            let parsed: unknown
            try {
              parsed = JSON.parse(line.slice(5).trim())
            } catch {
              continue
            }

            const event = parsed as {
              type?: unknown
              delta?: {type?: unknown, text?: unknown, stop_reason?: unknown}
              content_block?: {type?: unknown, text?: unknown}
              error?: {message?: unknown}
            }

            if (event.type === 'content_block_start') {
              const block = event.content_block
              if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
                text(block.text)
              }
              continue
            }

            if (event.type === 'content_block_delta') {
              const delta = event.delta
              if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
                text(delta.text)
              }
              continue
            }

            if (event.type === 'message_delta') {
              const reason = event.delta?.stop_reason
              if (typeof reason === 'string') {
                send({
                  object: 'chat.completion.chunk',
                  choices: [{index: 0, delta: {}, finish_reason: STOP[reason] ?? 'stop'}],
                })
              }
              continue
            }

            if (event.type === 'error') {
              const message =
                typeof event.error?.message === 'string'
                  ? event.error.message
                  : 'El proveedor cortó la respuesta.'
              send({error: {message}})
              continue
            }

            if (event.type === 'message_stop') {
              done()
              closed = true
            }
          }
        }
        if (!closed) {
          done()
        }
      } finally {
        controller.close()
      }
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
