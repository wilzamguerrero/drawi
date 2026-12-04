/**
 * Tipos compartidos para el puente de IA de INRE.
 *
 * Todo corre sobre APIs estándar Web (`Request`, `Response`, `ReadableStream`, `fetch`,
 * `crypto.subtle`) para ejecutarse sin cambios en:
 * - Vite dev server (`apps/editor/vite.config.ts`)
 * - Cloudflare Worker (`apps/worker/src/index.ts`)
 * - Cloudflare Pages Functions (`functions/api/*`)
 */

export interface AiEnv {
  FREEPI_TOKEN?: string
  OPENAI_API_KEY?: string
  ANTHROPIC_API_KEY?: string
  OPENROUTER_API_KEY?: string
  GITHUB_AI_TOKEN?: string
  NVIDIA_API_KEY?: string
  GITHUB_COPILOT_CLIENT_ID?: string
  AI_CUSTOM_PROVIDERS?: string
  AI_MODELS_URL?: string
  AI_MODELS_OFF?: string
  CF_PAGES?: string
  INRE_DEV?: string
}

export type BuiltinId =
  | 'freepi'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'github'
  | 'nvidia'

export type ChatRole = 'system' | 'user' | 'assistant'

export type MessagePart =
  | {type: 'text', text: string}
  | {type: 'image_url', image_url: {url: string, detail?: string}}

export interface ChatMessage {
  role: ChatRole
  content: string | MessagePart[]
}
