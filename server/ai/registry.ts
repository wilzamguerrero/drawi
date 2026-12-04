/**
 * Registro público de modelos (`models.dev/api.json`) con caché en memoria.
 */

import type {AiEnv} from './types.js'

const DEFAULT_URL = 'https://models.dev/api.json'
const TTL_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 2 * 60 * 1000
const TIMEOUT_MS = 10_000

export interface RegistryModel {
  id: string
  name: string
  ctx: number
  free: boolean
  reasoning: boolean
}

export interface RegistryProvider {
  id: string
  name: string
  api: string
  doc: string
  compatible: boolean
  models: Record<string, RegistryModel>
}

type Snapshot = Record<string, RegistryProvider>

function str(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

function projectProvider(id: string, raw: unknown): RegistryProvider | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const entry = raw as Record<string, unknown>
  const models: Record<string, RegistryModel> = {}

  const rawModels = entry.models
  if (typeof rawModels === 'object' && rawModels !== null) {
    let priced = false
    for (const value of Object.values(rawModels as Record<string, unknown>)) {
      const cost = (value as {cost?: {input?: unknown, output?: unknown}} | null)?.cost
      if (num(cost?.input) > 0 || num(cost?.output) > 0) {
        priced = true
        break
      }
    }

    for (const [modelId, value] of Object.entries(rawModels as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) {
        continue
      }
      const model = value as Record<string, unknown>
      const realId = str(model.id) || modelId
      const cost = model.cost as {input?: unknown, output?: unknown} | undefined
      const limit = model.limit as {context?: unknown} | undefined
      models[realId] = {
        id: realId,
        name: str(model.name) || realId,
        ctx: num(limit?.context),
        free: priced && num(cost?.input) === 0 && num(cost?.output) === 0,
        reasoning: model.reasoning === true,
      }
    }
  }

  return {
    id: str(entry.id) || id,
    name: str(entry.name) || id,
    api: str(entry.api),
    doc: str(entry.doc),
    compatible: str(entry.npm) === '@ai-sdk/openai-compatible',
    models,
  }
}

function project(raw: unknown): Snapshot {
  if (typeof raw !== 'object' || raw === null) {
    return {}
  }
  const out: Snapshot = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const provider = projectProvider(id, value)
    if (provider) {
      out[id] = provider
    }
  }
  return out
}

let cache: {at: number, data: Snapshot} | null = null
let failedAt = 0
let inflight: Promise<Snapshot | null> | null = null

async function download(url: string): Promise<Snapshot | null> {
  try {
    const response = await fetch(url, {
      headers: {Accept: 'application/json'},
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'follow',
    })
    if (!response.ok) {
      throw new Error(`models.dev respondió ${response.status}`)
    }
    const data = project(await response.json())
    if (Object.keys(data).length === 0) {
      throw new Error('registro vacío')
    }
    cache = {at: Date.now(), data}
    failedAt = 0
    return data
  } catch {
    failedAt = Date.now()
    return cache?.data ?? null
  }
}

export async function registry(env: AiEnv): Promise<Snapshot | null> {
  if (env.AI_MODELS_OFF === '1') {
    return null
  }

  const now = Date.now()
  if (cache && now - cache.at < TTL_MS) {
    return cache.data
  }
  if (!cache && failedAt && now - failedAt < RETRY_MS) {
    return null
  }

  const url = env.AI_MODELS_URL?.trim() || DEFAULT_URL
  inflight ??= download(url).finally(() => {
    inflight = null
  })
  return await inflight
}

export async function registryProvider(
  env: AiEnv,
  id: string
): Promise<RegistryProvider | null> {
  const all = await registry(env)
  if (!all || !Object.hasOwn(all, id)) {
    return null
  }
  return all[id] ?? null
}

function sameApi(a: string, b: string): boolean {
  const trim = (value: string): string =>
    value.toLowerCase().replace(/\/+$/, '').replace(/\/v\d+$/, '')
  return Boolean(a) && trim(a) === trim(b)
}

export async function registryByApi(
  env: AiEnv,
  base: string
): Promise<RegistryProvider | null> {
  const all = await registry(env)
  if (!all) {
    return null
  }
  for (const provider of Object.values(all)) {
    if (sameApi(provider.api, base)) {
      return provider
    }
  }
  return null
}

export interface DirectoryEntry {
  id: string
  name: string
  api: string
  doc: string
  models: number
}

export async function registryDirectory(
  env: AiEnv,
  exclude: readonly string[]
): Promise<DirectoryEntry[]> {
  const all = await registry(env)
  if (!all) {
    return []
  }
  const skip = new Set(exclude)
  const out: DirectoryEntry[] = []
  for (const provider of Object.values(all)) {
    if (skip.has(provider.id) || !provider.compatible) {
      continue
    }
    out.push({
      id: provider.id,
      name: provider.name,
      api: provider.api,
      doc: provider.doc,
      models: Object.keys(provider.models).length,
    })
  }
  out.sort((a, b) => a.name.localeCompare(b.name))
  return out
}
