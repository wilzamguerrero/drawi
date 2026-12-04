import {apiError} from './wire'

const ENDPOINT = '/api/freepi-device'
const DEFAULT_INTERVAL_S = 5
const MARGIN_MS = 1_500

export interface FreePiStart {
  sessionId: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresIn: number
  interval: number
  consentText: string
}

async function post(body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Accept: 'application/json'},
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) throw await apiError(response)
  return (await response.json()) as Record<string, unknown>
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function seconds(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export async function startFreePiFlow(signal?: AbortSignal): Promise<FreePiStart> {
  const data = await post({step: 'start'}, signal)

  const sessionId = text(data.session_id)
  const userCode = text(data.user_code)
  if (!sessionId || !userCode) {
    throw new Error(text(data.message) || 'free-pi no devolvió ningún código.')
  }

  return {
    sessionId,
    userCode,
    verificationUri: text(data.verification_uri) || 'https://github.com/login/device',
    verificationUriComplete: text(data.verification_uri_complete) || text(data.verification_uri),
    expiresIn: seconds(data.expires_in, 900),
    interval: Math.max(3, seconds(data.interval, DEFAULT_INTERVAL_S)),
    consentText: text(data.consent_text),
  }
}

export async function consentFreePi(sessionId: string, signal?: AbortSignal): Promise<void> {
  await post({step: 'consent', session_id: sessionId}, signal)
}

export interface FreePiToken {
  token: string
  days: number | null
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Espera cancelada.', 'AbortError'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new DOMException('Espera cancelada.', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, {once: true})
  })
}

export async function waitForFreePiToken(
  start: FreePiStart,
  signal?: AbortSignal
): Promise<FreePiToken> {
  await consentFreePi(start.sessionId, signal)

  const deadline = Date.now() + start.expiresIn * 1000
  let wait = start.interval

  for (;;) {
    await sleep(wait * 1000 + MARGIN_MS, signal)
    if (Date.now() > deadline) throw new Error('El código caducó. Empieza otra vez.')

    const data = await post({step: 'token', session_id: start.sessionId}, signal)
    const status = text(data.status)

    if (status === 'token') {
      const token = text(data.token)
      if (!token) throw new Error('free-pi no devolvió ningún token.')
      const days = data.days
      return {token, days: typeof days === 'number' ? days : null}
    }

    if (status === 'pending') {
      const asked = seconds(data.retry_after, 0)
      if (asked) wait = Math.max(wait, asked)
      continue
    }

    if (status === 'expired') throw new Error('El código caducó. Empieza otra vez.')
    if (status === 'consent') {
      throw new Error(text(data.message) || 'free-pi no registró el consentimiento.')
    }
    throw new Error(text(data.message) || 'free-pi no devolvió ningún token.')
  }
}

export interface FreePiAccount {
  handle: string
  tier: string
  remainingCredits: number | null
  allowanceCredits: number | null
  days: number | null
}

export async function freePiAccount(
  token: string,
  signal?: AbortSignal
): Promise<FreePiAccount | null> {
  if (!token.trim()) return null
  try {
    const data = await post({step: 'me', token}, signal)
    const num = (value: unknown): number | null =>
      typeof value === 'number' && Number.isFinite(value) ? value : null
    return {
      handle: text(data.handle),
      tier: text(data.tier),
      remainingCredits: num(data.remainingCredits),
      allowanceCredits: num(data.allowanceCredits),
      days: num(data.days),
    }
  } catch {
    return null
  }
}
