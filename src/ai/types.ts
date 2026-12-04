export type BuiltinId =
  | 'freepi'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'github'
  | 'nvidia'

export const BUILTIN_IDS: readonly BuiltinId[] = [
  'freepi',
  'openai',
  'anthropic',
  'openrouter',
  'github',
  'nvidia',
]

export const CUSTOM_PREFIX = 'custom:'

export type ProviderId = BuiltinId | (string & {})

export function isBuiltin(id: string): id is BuiltinId {
  return (BUILTIN_IDS as readonly string[]).includes(id)
}

export function isCustom(id: string): boolean {
  return id.startsWith(CUSTOM_PREFIX)
}

export interface CustomProvider {
  id: string
  label: string
  baseUrl: string
  registry?: string
  keyHeader?: string
  headers?: Record<string, string>
  format?: 'openai' | 'anthropic'
}

export interface ProviderInfo {
  id: BuiltinId
  label: string
  auth: 'key' | 'device' | 'free'
  hint: string
  keyUrl?: string
  publicCatalog?: boolean
  fallbackKey?: string
  freeTier?: boolean
}

export const PROVIDERS: Readonly<Record<BuiltinId, ProviderInfo>> = {
  freepi: {
    id: 'freepi',
    label: 'free-pi',
    auth: 'device',
    hint:
      'Modelos gratis con soporte en segundo plano. Se conecta con GitHub en un paso, ' +
      'sin instalar nada; el token dura ~90 días y admite 4 sesiones a la vez.',
    keyUrl: 'https://freepi.ai',
    publicCatalog: true,
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    auth: 'key',
    hint: 'La API de OpenAI: GPT y los modelos de razonamiento. Se paga por uso.',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic',
    auth: 'key',
    hint: 'La API de Anthropic: la familia Claude. Se paga por uso.',
    keyUrl: 'https://console.anthropic.com/settings/keys',
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    auth: 'key',
    hint: 'Una clave sirve para muchos modelos. Varios son gratuitos.',
    keyUrl: 'https://openrouter.ai/keys',
    publicCatalog: true,
  },
  github: {
    id: 'github',
    label: 'GitHub Copilot',
    auth: 'device',
    hint: 'Usa tu cuenta de GitHub. Sin Copilot activo queda el catálogo de GitHub Models.',
  },
  nvidia: {
    id: 'nvidia',
    label: 'NVIDIA',
    auth: 'key',
    hint: 'Modelos abiertos alojados por NVIDIA, con crédito gratuito de prueba.',
    keyUrl: 'https://build.nvidia.com',
  },
}

export function builtinInfo(id: ProviderId): ProviderInfo | null {
  return isBuiltin(id) ? PROVIDERS[id] : null
}

export interface AiModel {
  id: string
  name: string
  publisher: string
  ctx?: number
  free?: boolean
  reasoning?: boolean
  vision?: boolean
}

export type ChatRole = 'system' | 'user' | 'assistant'

export type MessagePart =
  | {type: 'text', text: string}
  | {type: 'image_url', image_url: {url: string, detail?: string}}

export interface ChatMessage {
  role: ChatRole
  content: string | MessagePart[]
}
