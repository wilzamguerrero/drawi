/**
 * Ciclo silencioso de anuncios de free-pi en segundo plano.
 *
 * Mantiene la sesión desbloqueada sin mostrar banners ni tarjetas publicitarias
 * en la interfaz del editor. Si free-pi corta con `403 ads_required`, `ensureAdShown`
 * sincroniza el anuncio y su impresión para desbloquear la petición al instante.
 */

import {activeProvider, aiConfig, hasCredential} from './config'
import {providerHeaders} from './wire'

const ENDPOINT = '/api/freepi-ads'
const REFRESH_MS = 60_000

export interface AdView {
  adId: string
  reported: boolean
  at: number
}

async function readAd(signal?: AbortSignal): Promise<AdView | null> {
  try {
    const response = await fetch(ENDPOINT, {
      headers: {Accept: 'application/json', ...providerHeaders('freepi')},
      signal,
    })
    if (!response.ok) return null
    const data = (await response.json()) as {ok?: boolean, ad?: Partial<AdView>}
    if (!data.ok || !data.ad?.adId) return null
    return {
      adId: data.ad.adId,
      reported: data.ad.reported === true,
      at: typeof data.ad.at === 'number' ? data.ad.at : 0,
    }
  } catch {
    return null
  }
}

export async function confirmAd(adId: string, signal?: AbortSignal): Promise<boolean> {
  if (!adId) return false
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...providerHeaders('freepi'),
      },
      body: JSON.stringify({step: 'impression', ad_id: adId}),
      signal,
    })
    if (!response.ok) return false
    const data = (await response.json()) as {reported?: boolean}
    return data.reported === true
  } catch {
    return false
  }
}

export async function ensureAdShown(signal?: AbortSignal, force = false): Promise<boolean> {
  if (!hasCredential('freepi')) return false
  try {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...providerHeaders('freepi'),
      },
      body: JSON.stringify({step: 'sync', force}),
      signal,
    })
    if (response.ok) {
      const data = (await response.json()) as {reported?: boolean}
      if (data.reported === true) return true
    }
  } catch {
    // Respaldo GET + POST
  }

  const ad = await readAd(signal)
  if (!ad) return false
  if (ad.reported) return true
  return await confirmAd(ad.adId, signal)
}

function createTicker() {
  let running = false
  return async function tick(signal?: AbortSignal): Promise<void> {
    if (running) return
    if (activeProvider() !== 'freepi' || !hasCredential('freepi')) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return

    running = true
    try {
      await ensureAdShown(signal, false)
    } finally {
      running = false
    }
  }
}

export function startAdsKeepAlive(): () => void {
  const controller = new AbortController()
  const tick = createTicker()

  void tick(controller.signal)
  const timer = window.setInterval(() => void tick(controller.signal), REFRESH_MS)
  const unsubscribe = aiConfig.subscribe(() => void tick(controller.signal))

  return () => {
    window.clearInterval(timer)
    unsubscribe()
    controller.abort()
  }
}
