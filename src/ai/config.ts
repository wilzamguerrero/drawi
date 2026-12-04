import {createStore} from './store'
import {
  BUILTIN_IDS,
  CUSTOM_PREFIX,
  isBuiltin,
  isCustom,
  PROVIDERS,
  type BuiltinId,
  type CustomProvider,
  type ProviderId,
} from './types'

const KEY = 'inre.ai.config'

export interface AiConfig {
  provider: ProviderId
  models: Record<string, string>
  keys: Record<string, string>
  custom: CustomProvider[]
}

const DEFAULT_PROVIDER: ProviderId = 'freepi'

const EMPTY: AiConfig = {
  provider: DEFAULT_PROVIDER,
  models: {},
  keys: {},
  custom: [],
}

function isProvider(value: unknown): value is ProviderId {
  if (typeof value !== 'string') {
    return false
  }
  if (isBuiltin(value)) {
    return true
  }
  return /^custom:[a-z0-9][a-z0-9-]{0,39}$/.test(value)
}

function pick(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (isProvider(id) && typeof raw === 'string' && raw) {
      out[id] = raw
    }
  }
  return out
}

export const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/
export const HEADER_VALUE = /^[\t\x20-\x7e]+$/

function pickHeaders(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {}
  }
  const out: Record<string, string> = {}
  for (const [name, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!HEADER_NAME.test(name)) continue
    if (typeof raw !== 'string' || !HEADER_VALUE.test(raw.trim())) continue
    out[name] = raw.trim()
  }
  return out
}

function pickCustom(value: unknown): CustomProvider[] {
  if (!Array.isArray(value)) {
    return []
  }
  const out: CustomProvider[] = []
  const seen = new Set<string>()
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) continue
    const {id, label, baseUrl, registry, keyHeader, headers, format} = raw as Record<string, unknown>
    if (typeof id !== 'string' || !isCustom(id) || !isProvider(id) || seen.has(id)) continue
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) continue
    seen.add(id)
    const entry: CustomProvider = {
      id,
      label: typeof label === 'string' && label.trim() ? label.trim() : id.slice(CUSTOM_PREFIX.length),
      baseUrl: baseUrl.trim(),
    }
    if (typeof registry === 'string' && registry) entry.registry = registry
    if (typeof keyHeader === 'string' && HEADER_NAME.test(keyHeader)) entry.keyHeader = keyHeader
    const extra = pickHeaders(headers)
    if (Object.keys(extra).length > 0) entry.headers = extra
    if (format === 'anthropic') entry.format = 'anthropic'
    out.push(entry)
  }
  return out
}

function read(): AiConfig {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return EMPTY
    const parsed = JSON.parse(raw) as Partial<AiConfig>
    const custom = pickCustom(parsed.custom)
    const provider = isProvider(parsed.provider) ? parsed.provider : EMPTY.provider
    return {
      provider: isCustom(provider) && !custom.some(entry => entry.id === provider)
        ? EMPTY.provider
        : provider,
      models: pick(parsed.models),
      keys: pick(parsed.keys),
      custom,
    }
  } catch {
    return EMPTY
  }
}

function write(config: AiConfig): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(config))
  } catch {
    // Modo privado o cuota llena.
  }
}

export const aiConfig = createStore<AiConfig>(read())
aiConfig.subscribe(write)

export function setProvider(provider: ProviderId): void {
  aiConfig.set(current => ({...current, provider}))
}

export function setModel(provider: ProviderId, model: string): void {
  aiConfig.set(current => ({...current, models: {...current.models, [provider]: model}}))
}

export function setKey(provider: ProviderId, key: string): void {
  const trimmed = key.trim()
  aiConfig.set((current) => {
    const keys = {...current.keys}
    if (trimmed) keys[provider] = trimmed
    else delete keys[provider]
    return {...current, keys}
  })
}

export function clearKey(provider: ProviderId): void {
  setKey(provider, '')
}

export function activeProvider(): ProviderId {
  return aiConfig.get().provider
}

export function browserKey(provider: ProviderId = activeProvider()): string | null {
  return aiConfig.get().keys[provider] ?? null
}

export function chosenModel(provider: ProviderId = activeProvider()): string | null {
  return aiConfig.get().models[provider] ?? null
}

export function customProviders(): readonly CustomProvider[] {
  return aiConfig.get().custom
}

export function customProvider(id: ProviderId): CustomProvider | null {
  return aiConfig.get().custom.find(entry => entry.id === id) ?? null
}

export function providerIds(): ProviderId[] {
  return [...BUILTIN_IDS, ...customProviders().map(entry => entry.id)]
}

export function providerLabel(id: ProviderId = activeProvider()): string {
  if (isBuiltin(id)) return PROVIDERS[id].label
  return customProvider(id)?.label ?? id.replace(CUSTOM_PREFIX, '')
}

function slugify(label: string): string {
  const slug = label
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '')
  return slug || 'api'
}

export interface NewProvider {
  label: string
  baseUrl: string
  registry?: string
  keyHeader?: string
  headers?: Record<string, string>
  format?: 'openai' | 'anthropic'
}

export function addCustomProvider(entry: NewProvider): string {
  const base = slugify(entry.label || entry.registry || 'api')
  const taken = new Set(customProviders().map(provider => provider.id))
  let id = CUSTOM_PREFIX + base
  for (let n = 2; taken.has(id); n += 1) {
    id = `${CUSTOM_PREFIX}${base}-${n}`
  }

  const provider: CustomProvider = {
    id,
    label: entry.label.trim() || base,
    baseUrl: entry.baseUrl.trim(),
  }
  if (entry.registry) provider.registry = entry.registry
  if (entry.keyHeader) provider.keyHeader = entry.keyHeader
  if (entry.headers && Object.keys(entry.headers).length > 0) provider.headers = entry.headers
  if (entry.format === 'anthropic') provider.format = 'anthropic'

  aiConfig.set(current => ({...current, custom: [...current.custom, provider], provider: id}))
  return id
}

export function removeCustomProvider(id: string): void {
  aiConfig.set((current) => {
    const keys = {...current.keys}
    const models = {...current.models}
    delete keys[id]
    delete models[id]
    return {
      provider: current.provider === id ? 'freepi' : current.provider,
      models,
      keys,
      custom: current.custom.filter(entry => entry.id !== id),
    }
  })
}

export const serverKeys = createStore<Partial<Record<BuiltinId, boolean>> | null>(null)
export const customPolicy = createStore<'off' | 'public' | 'local' | null>(null)

let probed = false

function pickFlags(value: unknown): Partial<Record<BuiltinId, boolean>> {
  if (typeof value !== 'object' || value === null) return {}
  const out: Partial<Record<BuiltinId, boolean>> = {}
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (isBuiltin(id) && typeof raw === 'boolean') out[id] = raw
  }
  return out
}

export async function probeServerKeys(): Promise<void> {
  if (probed) return
  probed = true
  try {
    const response = await fetch('/api/health', {headers: {Accept: 'application/json'}})
    if (!response.ok) return
    const data = (await response.json()) as {config?: {ai?: unknown, aiCustom?: unknown}}
    serverKeys.set(pickFlags(data.config?.ai))
    const policy = data.config?.aiCustom
    if (policy === 'off' || policy === 'public' || policy === 'local') customPolicy.set(policy)
  } catch {
    // Sin health; los ajustes pedirán la clave.
  }
}

export function hasCredential(provider: ProviderId = activeProvider()): boolean {
  if (isCustom(provider)) return customProvider(provider) !== null
  if (isBuiltin(provider) && PROVIDERS[provider].freeTier) return true
  return Boolean(browserKey(provider) ?? (isBuiltin(provider) && serverKeys.get()?.[provider]))
}

export function effectiveKey(provider: ProviderId = activeProvider()): string {
  const own = browserKey(provider)
  if (own) return own
  if (isBuiltin(provider)) return PROVIDERS[provider].fallbackKey ?? ''
  return ''
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === KEY) aiConfig.set(read())
  })
}
