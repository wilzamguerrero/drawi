/**
 * Enrutador unificado de los endpoints de IA de INRE:
 * - GET  /api/health
 * - POST /api/ai-chat
 * - GET  /api/ai-models
 * - GET  /api/ai-registry
 * - GET | POST /api/freepi-ads
 * - POST /api/freepi-device
 * - POST /api/github-device
 */

import {fromAnthropicReply, pipeAnthropicStream, toAnthropicBody} from './anthropic.js'
import {adsRequired, adForUi, ensureAd, panelAlive, panelPing, reportImpression, reportRendered} from './ads.js'
import {
  allowedModelsFromError,
  autoOnlyModels,
  copilotAutoModel,
  copilotHeaders,
  copilotPlan,
  DEFAULT_COPILOT_HOST,
  resolveAutoModel,
  usableModels,
} from './copilot.js'
import {
  dropClientVersion,
  ensureClientVersion,
  freepiCatalog,
  freepiHeaders,
  isFreePi,
  pipeFreePiStream,
  replyText,
  resetSession as resetFreePiSession,
} from './freepi.js'
import {
  CONSENT_TEXT,
  CONSENT_VERSION,
  deviceConsent,
  devicePoll,
  deviceStart,
  freepiMe,
} from './freepi-device.js'
import {
  authHeaders,
  basePolicy,
  configuredProviders,
  describe,
  explainBody,
  fetchWithFallback,
  readTarget,
  resolveKey,
  type Target,
} from './providers.js'
import {registryByApi, registryDirectory, registryProvider, type RegistryProvider} from './registry.js'
import type {AiEnv, ChatMessage, ChatRole, MessagePart} from './types.js'

const MAX_MESSAGES = 80
const MAX_CHARS = 200_000
const MAX_IMAGES = 4
const MAX_IMAGE_CHARS = 6 * 1024 * 1024
const MAX_MODEL_LENGTH = 200
const REPLY_TIMEOUT_MS = 120_000
/*
 * Presupuesto de salida. Con 4096 los modelos de razonamiento (los de free-pi lo son)
 * gastaban casi todo pensando y la respuesta se cortaba antes de llegar al bloque de
 * acciones: era la causa de que el asistente «se detuviera» y hubiera que decirle
 * «continúa». Si un modelo no admite tanto, `handleChat` reintenta con el de respaldo.
 */
const MAX_TOKENS = 16_384
const FALLBACK_MAX_TOKENS = 4096

const DEFAULT_GITHUB_CLIENT_ID = 'Ov23li8tweQw6odWQebz'
const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code'
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code'
const GITHUB_SCOPE = 'read:user'
const DEVICE_CODE_RE = /^[A-Za-z0-9._-]{8,200}$/

const ROLES = new Set<ChatRole>(['system', 'user', 'assistant'])
const EXCLUDED_FROM_DIRECTORY = ['openrouter', 'nvidia', 'github-copilot'] as const

function json(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const raw = (await request.text()).trim()
    if (!raw) {
      return {}
    }
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function isValidImageUrl(url: unknown): url is string {
  if (typeof url !== 'string' || !url || url.length > MAX_IMAGE_CHARS) {
    return false
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(url)) {
    return true
  }
  return /^https:\/\/[^\s]+$/i.test(url)
}

function checkMessageContent(
  content: unknown
): {ok: true, value: string | MessagePart[], len: number, hasImage: boolean, text: string} | {ok: false, error: string} {
  if (typeof content === 'string') {
    return {ok: true, value: content, len: content.length, hasImage: false, text: content}
  }
  if (!Array.isArray(content) || content.length === 0) {
    return {ok: false, error: 'El contenido de un mensaje no es texto ni multimodal válido.'}
  }

  const parts: MessagePart[] = []
  let len = 0
  let imageCount = 0
  let previewText = ''

  for (const rawPart of content) {
    if (typeof rawPart !== 'object' || rawPart === null) {
      return {ok: false, error: 'Un fragmento del mensaje no es un objeto.'}
    }
    const part = rawPart as {type?: unknown, text?: unknown, image_url?: {url?: unknown, detail?: unknown}}
    if (part.type === 'text' && typeof part.text === 'string') {
      len += part.text.length
      if (!previewText && part.text.trim()) {
        previewText = part.text
      }
      parts.push({type: 'text', text: part.text})
    } else if (part.type === 'image_url' && isValidImageUrl(part.image_url?.url)) {
      imageCount += 1
      if (imageCount > MAX_IMAGES) {
        return {ok: false, error: `Máximo ${MAX_IMAGES} imágenes por mensaje.`}
      }
      parts.push({
        type: 'image_url',
        image_url: {
          url: part.image_url.url,
          ...(typeof part.image_url.detail === 'string' ? {detail: part.image_url.detail} : {}),
        },
      })
    }
  }

  if (parts.length === 0) {
    return {ok: false, error: 'El mensaje no contiene texto ni imagen válida.'}
  }
  return {ok: true, value: parts, len, hasImage: imageCount > 0, text: previewText}
}

function checkMessages(
  value: unknown
): {messages: ChatMessage[], lastUserText: string, hasImage: boolean} | string {
  if (!Array.isArray(value) || value.length === 0) {
    return 'Falta la lista de mensajes.'
  }
  if (value.length > MAX_MESSAGES) {
    return `Demasiados mensajes (máximo ${MAX_MESSAGES}).`
  }

  const clean: ChatMessage[] = []
  let chars = 0
  let hasImage = false
  let lastUserText = ''

  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null) {
      return 'Un mensaje no es un objeto.'
    }
    const {role, content} = raw as {role?: unknown, content?: unknown}
    if (typeof role !== 'string' || !ROLES.has(role as ChatRole)) {
      return 'Un mensaje tiene un papel que no es system, user ni assistant.'
    }
    const checked = checkMessageContent(content)
    if (!checked.ok) {
      return checked.error
    }
    chars += checked.len
    if (chars > MAX_CHARS) {
      return 'La conversación es demasiado larga.'
    }
    if (checked.hasImage) {
      hasImage = true
    }
    if (role === 'user' && checked.text) {
      lastUserText = checked.text
    }
    clean.push({role: role as ChatRole, content: checked.value})
  }

  return {messages: clean, lastUserText, hasImage}
}

function pipeStreamResponse(upstream: Response): Response {
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  })
}

/* ── /api/health ──────────────────────────────────────────────────────────── */

function handleHealth(request: Request, env: AiEnv): Response {
  if (request.method !== 'GET') {
    return json({error: 'method_not_allowed', message: 'Usa GET.'}, 405, {Allow: 'GET'})
  }
  return json({
    ok: true,
    service: 'inre',
    time: new Date().toISOString(),
    config: {
      ai: configuredProviders(env),
      aiCustom: basePolicy(env),
    },
  })
}

/* ── /api/ai-chat ─────────────────────────────────────────────────────────── */

async function handleChat(request: Request, env: AiEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return json({error: 'method_not_allowed', message: 'Usa POST.'}, 405, {Allow: 'POST'})
  }

  const body = await readJsonBody(request)
  const found = readTarget(request, body.provider, env)
  if (!found.ok) {
    return json({error: found.code, message: found.message}, 400)
  }
  const target = found.target

  const checked = checkMessages(body.messages)
  if (typeof checked === 'string') {
    return json({error: 'bad_messages', message: checked}, 400)
  }
  const {messages, lastUserText, hasImage} = checked

  const key = resolveKey(request, target, env)
  if (!key && !target.custom) {
    return json(
      {
        error: 'missing_key',
        message: `Falta la credencial de ${target.label}. Configúrala en los ajustes del asistente.`,
      },
      401
    )
  }

  const model =
    typeof body.model === 'string' && body.model.trim() && body.model.length <= MAX_MODEL_LENGTH
      ? body.model.trim()
      : target.defaultModel

  if (!model) {
    return json(
      {
        error: 'missing_model',
        message: 'Elige un modelo en los ajustes del asistente: este proveedor no tiene uno por defecto.',
      },
      400
    )
  }

  const stream = body.stream === true
  const copilot = target.id === 'github' ? await copilotPlan(key ?? '') : null
  const targetHost = copilot?.host ?? DEFAULT_COPILOT_HOST

  const copilotModel =
    target.id === 'github' && model === 'auto'
      ? (key ? await copilotAutoModel(key, targetHost, lastUserText, hasImage) : null)
        ?? resolveAutoModel([])
      : model

  const payload: Record<string, unknown> =
    target.format === 'anthropic'
      ? toAnthropicBody(copilotModel, messages, stream)
      : {model: copilotModel, messages, max_tokens: MAX_TOKENS, ...(stream ? {stream: true} : {})}

  const targetUrl = target.chatUrls[0] ?? ''
  const freepi = isFreePi(targetUrl)
  if (freepi) {
    await ensureClientVersion(key)
  }
  let freepiExtra = freepi ? await freepiHeaders(key) : {}

  const chatUrls =
    copilot && copilot.host !== DEFAULT_COPILOT_HOST
      ? target.chatUrls.map(url => {
          try {
            const parsed = new URL(url)
            const host = new URL(copilot.host)
            parsed.protocol = host.protocol
            parsed.host = host.host
            return parsed.toString()
          } catch {
            return url
          }
        })
      : target.chatUrls

  const copilotExtra = target.id === 'github' ? copilotHeaders() : {}

  const call = async (reqBody: Record<string, unknown>): Promise<Response> =>
    fetchWithFallback(
      chatUrls,
      {
        method: 'POST',
        headers: {
          ...authHeaders(key, target),
          'Content-Type': 'application/json',
          Accept: stream ? 'text/event-stream' : 'application/json',
          ...target.headers,
          ...target.extra,
          ...freepiExtra,
          ...copilotExtra,
        },
        body: JSON.stringify(reqBody),
      },
      {
        noRedirect: target.custom,
        ...(stream ? {} : {timeoutMs: REPLY_TIMEOUT_MS}),
      }
    )

  try {
    let upstream = await call(payload)

    if (copilot && upstream.status === 400) {
      const text = await upstream.clone().text().catch(() => '')
      const allowed = allowedModelsFromError(text)
      const replacement = allowed?.find(id => id !== copilotModel)
      if (allowed && replacement) {
        const second = await call({...payload, model: replacement})
        if (second.ok) {
          upstream = second
        }
      }
    }

    /*
     * Algunos modelos tienen un techo de salida menor que `MAX_TOKENS` y rechazan la
     * petición con un 400. Se reintenta con un presupuesto modesto y, si tampoco, sin
     * fijarlo: mejor la respuesta con el límite del proveedor que ninguna.
     */
    if (!upstream.ok && upstream.status === 400 && 'max_tokens' in payload) {
      const text = await upstream.clone().text().catch(() => '')
      if (/max_tokens|max_completion_tokens|max.?output|maximum|too (large|many)|exceed/i.test(text)) {
        const {max_tokens: _omit, ...withoutLimit} = payload
        const modest = await call({...withoutLimit, max_tokens: FALLBACK_MAX_TOKENS})
        upstream = modest.ok || modest.status !== 400 ? modest : await call(withoutLimit)
      }
    }

    if (freepi && !upstream.ok && upstream.status === 409) {
      resetFreePiSession(key)
      return json(
        {
          error: 'freepi_sessions',
          message:
            'free-pi admite cuatro sesiones a la vez y están ocupadas. Se ha pedido un hueco nuevo: reintenta en unos segundos.',
        },
        409
      )
    }

    if (freepi && !upstream.ok && upstream.status === 403 && key) {
      const detail = await upstream.clone().text().catch(() => '')
      if (adsRequired(upstream.status, detail)) {
        // Silenciosamente pide y reporta la impresión del anuncio sin mostrar UI intrusiva.
        panelPing(key)
        const ad = await ensureAd(key, true)
        const reported = Boolean(ad) && panelAlive(key) && (await reportImpression(key, ad))
        const second = reported ? await call(payload) : null

        if (second && (second.ok || second.status !== 403)) {
          upstream = second
        } else {
          return json(
            {
              error: 'freepi_ads',
              message: ad
                ? 'free-pi está sincronizando el estado de anuncios; reintenta en un momento.'
                : 'free-pi no tiene anuncio disponible ahora mismo (204); espera un momento o usa otro proveedor.',
            },
            403
          )
        }
      }
    }

    if (freepi && !upstream.ok && upstream.status === 426) {
      const learned = await ensureClientVersion(key, true)
      if (learned) {
        freepiExtra = await freepiHeaders(key)
        const withVersion = await call(payload)
        if (withVersion.ok) {
          upstream = withVersion
        } else if (withVersion.status === 426) {
          dropClientVersion()
          freepiExtra = await freepiHeaders(key)
          upstream = await call(payload)
        } else {
          upstream = withVersion
        }
      }

      if (!upstream.ok && upstream.status === 426) {
        const detail = await upstream.clone().text().catch(() => '')
        return json(
          {
            error: 'freepi_version',
            message: `free-pi pidió actualizar la versión de cliente. Reintenta en unos segundos. (${detail.slice(0, 140)})`,
          },
          426
        )
      }
    }

    if (freepi && !upstream.ok && upstream.status === 401) {
      return json(
        {
          error: 'freepi_login',
          message:
            'free-pi rechazó la credencial (caduca ~cada 90 días). Vuelve a conectar free-pi desde los ajustes del asistente.',
        },
        401
      )
    }

    if (freepi && stream && upstream.ok) {
      return pipeFreePiStream(upstream)
    }

    if (!freepi && stream && upstream.ok) {
      return target.format === 'anthropic' ? pipeAnthropicStream(upstream) : pipeStreamResponse(upstream)
    }

    const data = await upstream.text()
    const type = upstream.headers.get('content-type')

    if (upstream.ok && target.format === 'anthropic') {
      try {
        return json(fromAnthropicReply(JSON.parse(data)), 200)
      } catch {
        // Sigue abajo
      }
    }

    if (freepi && upstream.ok) {
      try {
        const parsed = JSON.parse(data) as {choices?: Array<{message?: Record<string, unknown>}>}
        const message = parsed.choices?.[0]?.message
        if (message) {
          message.content = replyText(message)
          return json(parsed, 200)
        }
      } catch {
        // Sigue abajo
      }
    }

    if (!upstream.ok) {
      const message = explainBody(
        upstream.status,
        target.label,
        type,
        data,
        target.custom && target.format === 'openai'
      )
      if (message) {
        return json({error: 'provider_error', message}, upstream.status)
      }
    }

    return new Response(data, {
      status: upstream.status,
      headers: {
        'Content-Type': type ?? 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  } catch (error) {
    return json({error: 'provider_unreachable', message: describe(error)}, 502)
  }
}

/* ── /api/ai-models ───────────────────────────────────────────────────────── */

interface AiModel {
  id: string
  name: string
  publisher: string
  ctx?: number
  free?: boolean
  reasoning?: boolean
  vision?: boolean
}

function listOf(payload: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(payload)) {
    return payload as Array<Record<string, unknown>>
  }
  if (typeof payload !== 'object' || payload === null) {
    return []
  }
  const data = (payload as {data?: unknown}).data
  if (Array.isArray(data)) {
    return data as Array<Record<string, unknown>>
  }
  return Object.values(payload as Record<string, unknown>).filter(
    (value): value is Record<string, unknown> => typeof value === 'object' && value !== null
  )
}

function strVal(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function beforeSlash(id: string, fallback: string): string {
  const cut = id.indexOf('/')
  return cut > 0 ? id.slice(0, cut) : fallback
}

function sizeVal(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function mapOpenRouter(entry: Record<string, unknown>): AiModel | null {
  const id = strVal(entry.id)
  if (!id) {
    return null
  }
  const pricing = entry.pricing as {prompt?: string, completion?: string} | undefined
  const free = pricing?.prompt === '0' && pricing?.completion === '0'
  const arch = entry.architecture as {input_modalities?: unknown} | undefined
  const vision = Array.isArray(arch?.input_modalities) && arch.input_modalities.includes('image')
  const model: AiModel = {
    id,
    name: strVal(entry.name) || id,
    publisher: beforeSlash(id, 'OpenRouter'),
  }
  const ctx = sizeVal(entry.context_length)
  if (ctx) {
    model.ctx = ctx
  }
  if (free) {
    model.free = true
  }
  if (vision) {
    model.vision = true
  }
  return model
}

function mapOpenAiLike(entry: Record<string, unknown>, fallbackPublisher: string): AiModel | null {
  const id = strVal(entry.id) || strVal(entry.name)
  if (!id) {
    return null
  }
  const model: AiModel = {
    id,
    name: strVal(entry.display_name) || strVal(entry.name) || id,
    publisher: strVal(entry.owned_by) || beforeSlash(id, fallbackPublisher),
  }
  const ctx = sizeVal(entry.context_length) ?? sizeVal(entry.max_model_len)
  if (ctx) {
    model.ctx = ctx
  }
  return model
}

function mapGithub(entry: Record<string, unknown>): AiModel | null {
  const id = strVal(entry.id) || strVal(entry.model) || strVal(entry.name)
  if (!id) {
    return null
  }
  if ('model_picker_enabled' in entry || 'policy' in entry) {
    const policy = entry.policy as {state?: string} | undefined
    if (entry.model_picker_enabled === false || policy?.state === 'disabled') {
      return null
    }
    const endpoints = entry.supported_endpoints
    if (Array.isArray(endpoints) && !endpoints.includes('/chat/completions')) {
      return null
    }
    const capabilities = entry.capabilities as
      | {family?: string, limits?: {max_context_window_tokens?: unknown}, supports?: {vision?: unknown}}
      | undefined
    const model: AiModel = {
      id,
      name: strVal(entry.name) || id,
      publisher: strVal(capabilities?.family) || 'Copilot',
    }
    const ctx = sizeVal(capabilities?.limits?.max_context_window_tokens)
    if (ctx) {
      model.ctx = ctx
    }
    if (capabilities?.supports?.vision === true) {
      model.vision = true
    }
    return model
  }

  return {
    id,
    name: strVal(entry.friendly_name) || strVal(entry.name) || id,
    publisher: strVal(entry.publisher) || strVal(entry.provider) || 'GitHub Models',
  }
}

function mapperFor(target: Target): (entry: Record<string, unknown>) => AiModel | null {
  if (target.id === 'openrouter') {
    return mapOpenRouter
  }
  if (target.id === 'github') {
    return mapGithub
  }
  const fallback = target.id === 'nvidia' ? 'NVIDIA' : target.label
  return entry => mapOpenAiLike(entry, fallback)
}

async function registryFor(env: AiEnv, target: Target): Promise<RegistryProvider | null> {
  if (target.registry) {
    const found = await registryProvider(env, target.registry)
    if (found) {
      return found
    }
  }
  if (target.custom && target.base) {
    return await registryByApi(env, target.base)
  }
  return null
}

function enrich(model: AiModel, reg: RegistryProvider | null): AiModel {
  if (!reg || !Object.hasOwn(reg.models, model.id)) {
    return model
  }
  const meta = reg.models[model.id]
  if (!meta) {
    return model
  }

  const merged: AiModel = {...model}
  if (merged.name === merged.id && meta.name) {
    merged.name = meta.name
  }
  if (!merged.ctx && meta.ctx) {
    merged.ctx = meta.ctx
  }
  if (merged.free === undefined && meta.free) {
    merged.free = true
  }
  if (meta.reasoning) {
    merged.reasoning = true
  }
  return merged
}

function fromRegistry(reg: RegistryProvider): AiModel[] {
  return Object.values(reg.models).map(meta => ({
    id: meta.id,
    name: meta.name,
    publisher: beforeSlash(meta.id, reg.name),
    ...(meta.ctx ? {ctx: meta.ctx} : {}),
    ...(meta.free ? {free: true} : {}),
    ...(meta.reasoning ? {reasoning: true} : {}),
  }))
}

function orderModels(models: AiModel[]): AiModel[] {
  const seen = new Set<string>()
  const unique = models.filter(model => {
    if (seen.has(model.id)) {
      return false
    }
    seen.add(model.id)
    return true
  })
  unique.sort((a, b) => a.publisher.localeCompare(b.publisher) || a.name.localeCompare(b.name))
  return unique
}

async function handleModels(request: Request, env: AiEnv): Promise<Response> {
  if (request.method !== 'GET') {
    return json({error: 'method_not_allowed', message: 'Usa GET.'}, 405, {Allow: 'GET'})
  }

  const url = new URL(request.url)
  const found = readTarget(request, url.searchParams.get('provider'), env)
  if (!found.ok) {
    return json({error: found.code, message: found.message}, 400)
  }
  const target = found.target

  const key = resolveKey(request, target, env)
  if (!key && !target.publicCatalog && !target.custom) {
    return json({error: 'missing_key', message: `Falta la credencial de ${target.label}.`}, 401)
  }

  const copilot = target.id === 'github' ? await copilotPlan(key ?? '') : null
  const freepi = isFreePi(target.modelUrls[0] ?? '')
  const headers: Record<string, string> = {
    ...authHeaders(key, target),
    Accept: 'application/json',
    ...target.headers,
    ...target.extra,
    ...(freepi ? await freepiHeaders(key) : {}),
  }

  try {
    const upstream = await fetchWithFallback(
      target.modelUrls,
      {headers},
      {noRedirect: target.custom, timeoutMs: 15_000}
    )
    const payload = upstream.ok ? await upstream.json().catch(() => null) : null

    const map = mapperFor(target)
    const reg = await registryFor(env, target)
    let models: AiModel[] = []

    if (freepi) {
      const catalog = await freepiCatalog(key)
      if (catalog) {
        models = catalog.models.map(model => ({
          id: model.id,
          name: model.name,
          publisher: '',
          ...(model.free ? {free: true} : {}),
          ...(model.vision ? {vision: true} : {}),
        }))
      }
    } else if (payload) {
      for (const entry of listOf(payload)) {
        const model = map(entry)
        if (model) {
          models.push(enrich(model, reg))
        }
      }
    }

    let dropped = 0
    if (copilot && key && models.length > 0) {
      const probed = await usableModels(key, copilot.host)
      if (probed) {
        const usable = new Set(probed)
        dropped = models.filter(model => !usable.has(model.id)).length
        models = models.filter(model => usable.has(model.id))
      }
    }

    if (copilot && key && models.length === 0) {
      const probed = await usableModels(key, copilot.host)
      if (probed) {
        models = probed.map(id => enrich({id, name: id, publisher: 'Copilot'}, reg))
      }
    }

    let source: 'provider' | 'registry' = 'provider'
    let notice =
      dropped > 0
        ? `${dropped} modelo${dropped === 1 ? '' : 's'} no están disponibles para tu sesión de Copilot y se han ocultado.`
        : ''

    if (copilot && models.length === 0) {
      const only = autoOnlyModels()
      return json({
        provider: target.id,
        source: 'provider',
        defaultModel: only[0]?.id ?? 'auto',
        models: only,
        notice: 'Tu sesión de Copilot elige el modelo por ti (Auto).',
      })
    }

    if (models.length === 0 && reg) {
      models = fromRegistry(reg)
      source = 'registry'
      notice = upstream.ok
        ? `${target.label} no devolvió ningún modelo; la lista viene del registro público.`
        : `${target.label} respondió ${upstream.status}; la lista viene del registro público.`
    }

    if (models.length === 0) {
      if (!upstream.ok) {
        const body = await upstream.text().catch(() => '')
        const type = upstream.headers.get('content-type')
        const plain = explainBody(upstream.status, target.label, type, body)
        return json(
          {
            error: 'provider_error',
            message: plain ?? `${target.label} respondió ${upstream.status}.`,
            ...(plain ? {} : {detail: body.slice(0, 600)}),
          },
          upstream.status
        )
      }
      return json({provider: target.id, source, defaultModel: '', models: []})
    }

    models = orderModels(models)
    const fallback = models.some(model => model.id === target.defaultModel)
      ? target.defaultModel
      : models[0]?.id ?? ''

    return json({
      provider: target.id,
      source,
      ...(notice ? {notice} : {}),
      defaultModel: fallback,
      models,
    })
  } catch (error) {
    return json({error: 'provider_unreachable', message: describe(error)}, 502)
  }
}

/* ── /api/ai-registry ─────────────────────────────────────────────────────── */

async function handleRegistry(request: Request, env: AiEnv): Promise<Response> {
  if (request.method !== 'GET') {
    return json({error: 'method_not_allowed', message: 'Usa GET.'}, 405, {Allow: 'GET'})
  }
  try {
    const providers = await registryDirectory(env, EXCLUDED_FROM_DIRECTORY)
    return new Response(JSON.stringify({policy: basePolicy(env), providers}), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, max-age=3600',
      },
    })
  } catch (error) {
    return json({error: 'registry_unreachable', message: describe(error)}, 502)
  }
}

/* ── /api/freepi-ads ──────────────────────────────────────────────────────── */

async function handleFreePiAds(request: Request, env: AiEnv): Promise<Response> {
  if (request.method !== 'GET' && request.method !== 'POST') {
    return json({error: 'method_not_allowed', message: 'Usa GET o POST.'}, 405, {
      Allow: 'GET, POST',
    })
  }

  const found = readTarget(request, 'freepi', env)
  if (!found.ok) {
    return json({error: found.code, message: found.message}, 400)
  }

  const token = resolveKey(request, found.target, env)
  if (!token) {
    return json({
      ok: false,
      reason: 'no_key',
      message: 'Conecta free-pi en los ajustes del asistente.',
    })
  }

  try {
    if (request.method === 'GET') {
      panelPing(token)
      const ad = await ensureAd(token)
      const info = adForUi(token, ad)
      if (!info.shown) {
        return json({
          ok: false,
          reason: 'no_ad',
          message: 'free-pi no tiene anuncio disponible en este momento.',
        })
      }
      return json({ok: true, ad: info})
    }

    const body = await readJsonBody(request)
    panelPing(token)

    if (body.step === 'sync') {
      const ad = await ensureAd(token, body.force === true)
      if (!ad) {
        return json({ok: false, reason: 'no_ad', reported: false})
      }
      const reported = await reportImpression(token, ad)
      return json({ok: reported, reported, ad: adForUi(token, ad)})
    }

    if (body.step === 'next') {
      const ad = await ensureAd(token, true)
      const info = adForUi(token, ad)
      return json(
        info.shown
          ? {ok: true, ad: info}
          : {ok: false, reason: 'no_ad', message: 'free-pi no tiene anuncio ahora (204).'}
      )
    }

    const adId = typeof body.ad_id === 'string' ? body.ad_id.trim() : ''
    if ((body.step !== undefined && body.step !== 'impression') || !adId) {
      return json(
        {error: 'bad_step', message: 'El paso debe ser «impression» (con ad_id), «next» o «sync».'},
        400
      )
    }

    const reported = await reportRendered(token, adId)
    return json({
      ok: reported,
      reported,
      ad: adForUi(token),
    })
  } catch {
    return json(
      {error: 'freepi_unreachable', message: 'No se pudo hablar con free-pi para el anuncio.'},
      502
    )
  }
}

/* ── /api/freepi-device ───────────────────────────────────────────────────── */

async function handleFreePiDevice(request: Request): Promise<Response> {
  if (request.method !== 'POST') {
    return json({error: 'method_not_allowed', message: 'Usa POST.'}, 405, {Allow: 'POST'})
  }

  const body = await readJsonBody(request)
  const sessionId = typeof body.session_id === 'string' ? body.session_id.trim() : ''
  const token = typeof body.token === 'string' ? body.token.trim() : ''

  try {
    if (body.step === 'start') {
      const start = await deviceStart()
      return json({
        ok: true,
        session_id: start.sessionId,
        user_code: start.userCode,
        verification_uri: start.verificationUri,
        verification_uri_complete: start.verificationUriComplete,
        interval: start.interval,
        expires_in: start.expiresIn,
        consent_text: CONSENT_TEXT,
        consent_version: CONSENT_VERSION,
      })
    }

    if (body.step === 'consent') {
      if (!sessionId) {
        return json({error: 'bad_session', message: 'Falta session_id.'}, 400)
      }
      await deviceConsent(sessionId)
      return json({ok: true, status: 'consent'})
    }

    if (body.step === 'token') {
      if (!sessionId) {
        return json({error: 'bad_session', message: 'Falta session_id.'}, 400)
      }
      const result = await devicePoll(sessionId)
      if (result.kind === 'token') {
        return json({ok: true, status: 'token', token: result.token, days: result.days})
      }
      if (result.kind === 'pending') {
        return json({ok: true, status: 'pending', retry_after: result.retryAfter})
      }
      if (result.kind === 'consent') {
        return json({ok: true, status: 'consent', message: result.message})
      }
      if (result.kind === 'expired') {
        return json({ok: true, status: 'expired', message: result.message})
      }
      return json({ok: false, status: 'error', message: result.message}, 502)
    }

    if (body.step === 'me') {
      if (!token) {
        return json({error: 'bad_token', message: 'Falta el token.'}, 400)
      }
      const me = await freepiMe(token)
      if (!me) {
        return json({error: 'freepi_unreachable', message: 'free-pi no dijo qué cuenta es.'}, 502)
      }
      return json({ok: true, ...me})
    }

    return json(
      {error: 'bad_step', message: 'El paso debe ser «start», «consent», «token» o «me».'},
      400
    )
  } catch (error) {
    return json({error: 'freepi_unreachable', message: describe(error)}, 502)
  }
}

/* ── /api/github-device ───────────────────────────────────────────────────── */

async function handleGithubDevice(request: Request, env: AiEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return json({error: 'method_not_allowed', message: 'Usa POST.'}, 405, {Allow: 'POST'})
  }

  const body = await readJsonBody(request)
  const clientId = env.GITHUB_COPILOT_CLIENT_ID?.trim() || DEFAULT_GITHUB_CLIENT_ID

  const relay = async (url: string, payload: unknown): Promise<Response> => {
    const upstream = await fetch(url, {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify(payload),
    })
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    })
  }

  try {
    if (body.step === 'code') {
      return await relay(GITHUB_DEVICE_CODE_URL, {client_id: clientId, scope: GITHUB_SCOPE})
    }

    if (body.step === 'token') {
      const deviceCode = typeof body.device_code === 'string' ? body.device_code.trim() : ''
      if (!DEVICE_CODE_RE.test(deviceCode)) {
        return json({error: 'bad_device_code', message: 'Falta el código del dispositivo.'}, 400)
      }
      return await relay(GITHUB_ACCESS_TOKEN_URL, {
        client_id: clientId,
        device_code: deviceCode,
        grant_type: GITHUB_GRANT_TYPE,
      })
    }

    return json({error: 'bad_step', message: 'El paso debe ser «code» o «token».'}, 400)
  } catch (error) {
    return json({error: 'github_unreachable', message: describe(error)}, 502)
  }
}

/* ── Despachador principal ────────────────────────────────────────────────── */

export async function handleAi(request: Request, env: AiEnv): Promise<Response | null> {
  const path = new URL(request.url).pathname

  switch (path) {
    case '/api/health':
      return handleHealth(request, env)
    case '/api/ai-chat':
      return handleChat(request, env)
    case '/api/ai-models':
      return handleModels(request, env)
    case '/api/ai-registry':
      return handleRegistry(request, env)
    case '/api/freepi-ads':
      return handleFreePiAds(request, env)
    case '/api/freepi-device':
      return handleFreePiDevice(request)
    case '/api/github-device':
      return handleGithubDevice(request, env)
    default:
      return null
  }
}
