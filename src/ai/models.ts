import type {AiModel, ProviderId} from './types'
import {apiError, providerHeaders, wireProvider} from './wire'

const TTL_MS = 60 * 60 * 1000
const PREFIX = 'inre.ai.models.'

export interface Catalog {
  defaultModel: string
  models: AiModel[]
  source: 'provider' | 'registry'
  notice?: string
}

interface Cached extends Catalog {
  at: number
}

const memory = new Map<ProviderId, Cached>()

function catalogOf(cached: Cached): Catalog {
  return {
    defaultModel: cached.defaultModel,
    models: cached.models,
    source: cached.source,
    ...(cached.notice ? {notice: cached.notice} : {}),
  }
}

function fromStorage(provider: ProviderId): Cached | null {
  try {
    const raw = localStorage.getItem(PREFIX + provider)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Cached>
    if (!Array.isArray(parsed.models) || typeof parsed.at !== 'number') return null
    return {
      at: parsed.at,
      defaultModel: typeof parsed.defaultModel === 'string' ? parsed.defaultModel : '',
      models: parsed.models as AiModel[],
      source: parsed.source === 'registry' ? 'registry' : 'provider',
      ...(typeof parsed.notice === 'string' && parsed.notice ? {notice: parsed.notice} : {}),
    }
  } catch {
    return null
  }
}

function save(provider: ProviderId, cached: Cached): void {
  memory.set(provider, cached)
  try {
    localStorage.setItem(PREFIX + provider, JSON.stringify(cached))
  } catch {
    // Cuota llena
  }
}

export function cachedCatalog(provider: ProviderId): Catalog | null {
  const cached = memory.get(provider) ?? fromStorage(provider)
  if (!cached) return null
  memory.set(provider, cached)
  return catalogOf(cached)
}

export function forgetCatalog(provider: ProviderId): void {
  memory.delete(provider)
  try {
    localStorage.removeItem(PREFIX + provider)
  } catch {
    // Ignorar
  }
}

export async function listModels(
  provider: ProviderId,
  options: {force?: boolean, signal?: AbortSignal} = {}
): Promise<Catalog> {
  if (!options.force) {
    const cached = memory.get(provider) ?? fromStorage(provider)
    if (cached && Date.now() - cached.at < TTL_MS) {
      memory.set(provider, cached)
      return catalogOf(cached)
    }
  }

  const wire = encodeURIComponent(wireProvider(provider))
  const response = await fetch(`/api/ai-models?provider=${wire}`, {
    headers: {Accept: 'application/json', ...providerHeaders(provider)},
    signal: options.signal,
  })

  if (!response.ok) throw await apiError(response)

  const data = (await response.json()) as {
    defaultModel?: unknown
    models?: unknown
    source?: unknown
    notice?: unknown
  }
  const catalog: Catalog = {
    defaultModel: typeof data.defaultModel === 'string' ? data.defaultModel : '',
    models: Array.isArray(data.models) ? (data.models as AiModel[]) : [],
    source: data.source === 'registry' ? 'registry' : 'provider',
    ...(typeof data.notice === 'string' && data.notice ? {notice: data.notice} : {}),
  }

  if (catalog.models.length > 0) save(provider, {...catalog, at: Date.now()})
  return catalog
}
