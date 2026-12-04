/**
 * Gestión silenciosa de anuncios de free-pi en segundo plano.
 *
 * free-pi exige pedir `/ads/next?slot=banner` y reportar `/ads/impression`
 * (disparando antes el píxel de `gravity` si aplica) para no cortar las respuestas
 * con `403 ads_required`. Todo el ciclo ocurre entre el servidor y el keep-alive
 * en segundo plano sin mostrar tarjetas ni banners en la interfaz.
 *
 * El `click_token` nunca sale del servidor.
 */

import {FREEPI_ROOT, ensureClientVersion, freepiHeaders} from './freepi.js'

const AD_TTL_MS = 240_000
const PANEL_ALIVE_MS = 120_000
const ADS_TIMEOUT_MS = 12_000
const GRAVITY_HOSTS = ['trygravity.ai', 'trygravity.com']
const MAX_ENTRIES = 50

export interface AdCreative {
  headline: string
  body: string
  cta: string
  accent: string
}

export interface FreePiAd {
  adId: string
  clickToken: string
  clickUrl: string
  source: string
  impUrl: string
  creative: AdCreative
}

export interface AdForUi {
  adId: string
  headline: string
  body: string
  cta: string
  accent: string
  clickUrl: string
  source: string
  shown: boolean
  reported: boolean
  at: number
}

interface Entry {
  ad: FreePiAd | null
  at: number
  postedToken: string
  panelAt: number
}

const STATE = new Map<string, Entry>()

function entry(token: string): Entry {
  let state = STATE.get(token)
  if (state !== undefined) {
    return state
  }

  state = {ad: null, at: 0, postedToken: '', panelAt: 0}
  if (STATE.size >= MAX_ENTRIES) {
    const oldest = STATE.keys().next()
    if (!oldest.done) {
      STATE.delete(oldest.value)
    }
  }
  STATE.set(token, state)
  return state
}

export function panelPing(token: string): void {
  entry(token).panelAt = Date.now()
}

export function panelAlive(token: string): boolean {
  return Date.now() - entry(token).panelAt <= PANEL_ALIVE_MS
}

export function adsRequired(status: number, body: string): boolean {
  if (status !== 403) {
    return false
  }
  const text = (body || '').toLowerCase()
  return (
    text.includes('ads_required')
    || text.includes("ads aren't displaying")
    || text.includes("ads aren't shown")
    || text.includes('ads_required_error')
  )
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function httpsUrl(value: unknown): string {
  const raw = str(value)
  if (!raw) {
    return ''
  }
  try {
    return new URL(raw).protocol === 'https:' ? raw : ''
  } catch {
    return ''
  }
}

function isGravityPixel(value: string): boolean {
  try {
    const url = new URL(value)
    const host = url.hostname.toLowerCase()
    return (
      url.protocol === 'https:'
      && GRAVITY_HOSTS.some(known => host === known || host.endsWith(`.${known}`))
    )
  } catch {
    return false
  }
}

function normalizeAd(raw: unknown): FreePiAd | null {
  if (typeof raw !== 'object' || raw === null) {
    return null
  }
  const data = raw as Record<string, unknown>
  const creative = (typeof data.creative === 'object' && data.creative !== null
    ? data.creative
    : {}) as Record<string, unknown>

  const adId = str(data.ad_id)
  const clickToken = str(data.click_token)
  if (!adId || !clickToken) {
    return null
  }

  return {
    adId,
    clickToken,
    clickUrl: httpsUrl(data.click_url),
    source: str(data.source) || 'own',
    impUrl: httpsUrl(data.imp_url),
    creative: {
      headline: str(creative.headline),
      body: str(creative.body),
      cta: str(creative.cta),
      accent: str(creative.accent),
    },
  }
}

async function adHeaders(token: string): Promise<Record<string, string>> {
  await ensureClientVersion(token)
  return {
    ...(await freepiHeaders(token)),
    Authorization: `Bearer ${token}`,
    Accept: 'application/json',
  }
}

async function nextAd(token: string, slot = 'banner'): Promise<FreePiAd | null> {
  const url = `${FREEPI_ROOT}/ads/next?slot=${encodeURIComponent(slot)}`
  try {
    const response = await fetch(url, {
      headers: await adHeaders(token),
      signal: AbortSignal.timeout(ADS_TIMEOUT_MS),
    })
    if (response.status === 204 || !response.ok) {
      return null
    }
    return normalizeAd(await response.json())
  } catch {
    return null
  }
}

async function fireImpressionPixel(ad: FreePiAd): Promise<boolean> {
  if (ad.source !== 'gravity' || !isGravityPixel(ad.impUrl)) {
    return false
  }
  try {
    await fetch(ad.impUrl, {signal: AbortSignal.timeout(3_000)})
    return true
  } catch {
    return true
  }
}

export async function reportImpression(token: string, ad: FreePiAd | null): Promise<boolean> {
  if (!token || !ad) {
    return false
  }
  const state = entry(token)
  if (state.postedToken === ad.clickToken) {
    return true
  }

  const fired = await fireImpressionPixel(ad)
  const body: Record<string, unknown> = {ad_id: ad.adId, click_token: ad.clickToken}
  if (fired) {
    body.imp_fired = true
  }

  try {
    const response = await fetch(`${FREEPI_ROOT}/ads/impression`, {
      method: 'POST',
      headers: {...(await adHeaders(token)), 'Content-Type': 'application/json'},
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ADS_TIMEOUT_MS),
    })
    if (!response.ok) {
      return false
    }
    state.postedToken = ad.clickToken
    return true
  } catch {
    return false
  }
}

export async function ensureAd(token: string, force = false): Promise<FreePiAd | null> {
  if (!token) {
    return null
  }
  const state = entry(token)
  const now = Date.now()

  if (!force && state.ad && now - state.at < AD_TTL_MS) {
    return state.ad
  }

  const ad = await nextAd(token)
  if (!ad) {
    return state.ad
  }
  state.ad = ad
  state.at = now
  return ad
}

export function adForUi(token: string, ad: FreePiAd | null = null): AdForUi {
  const state = entry(token)
  const current = ad ?? state.ad
  return {
    adId: current?.adId ?? '',
    headline: current?.creative.headline ?? '',
    body: current?.creative.body ?? '',
    cta: current?.creative.cta ?? '',
    accent: current?.creative.accent ?? '',
    clickUrl: current?.clickUrl ?? '',
    source: current?.source ?? '',
    shown: Boolean(current),
    reported: current !== null && state.postedToken === current.clickToken,
    at: Math.round(state.at / 1000),
  }
}

export async function reportRendered(token: string, adId: string): Promise<boolean> {
  if (!token || !adId) {
    return false
  }
  const state = entry(token)
  if (state.ad?.adId !== adId) {
    // En Workers sin memoria compartida entre isolates, asegura un anuncio vigente y repórtalo.
    const ad = await ensureAd(token, false)
    if (!ad) {
      return false
    }
    return reportImpression(token, ad)
  }
  return reportImpression(token, state.ad)
}
