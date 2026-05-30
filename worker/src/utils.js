const TEXT_ENCODER = new TextEncoder()

function safeFromCodePoint(code) {
  return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
}

/**
 * Strip Mastodon HTML markup while preserving line breaks and decoding entities.
 */
export function stripHtml(html) {
  if (!html) return ''
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => safeFromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => safeFromCodePoint(Number.parseInt(dec, 10)))
    .trim()
}

/**
 * Format an ISO timestamp into a stable UTC readable string.
 */
export function formatDate(isoStr) {
  const d = new Date(isoStr)
  if (Number.isNaN(d.getTime())) return ''
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const pad = (n) => String(n).padStart(2, '0')
  return `${months[d.getUTCMonth()]} ${pad(d.getUTCDate())}, ${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
}

/**
 * Escape SQLite LIKE wildcards so user queries match literal characters.
 */
export function escapeLike(query) {
  return query.replace(/[\\%_]/g, '\\$&')
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlDecode(value) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function randomToken(byteLength = 32) {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength))
  return base64UrlEncode(bytes)
}

async function sha256Bytes(input) {
  const bytes = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

export async function createPkcePair() {
  const verifier = randomToken(48)
  const challenge = base64UrlEncode(await sha256Bytes(verifier))
  return { verifier, challenge }
}

/**
 * Encrypt a small sensitive value (e.g. Mastodon access token) with AES-GCM.
 */
export async function encryptSecret(secret, value) {
  const keyBytes = await sha256Bytes(`encrypt:${secret}`)
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, TEXT_ENCODER.encode(value)))
  return `${base64UrlEncode(iv)}.${base64UrlEncode(ciphertext)}`
}

export async function decryptSecret(secret, payload) {
  if (!payload || !payload.includes('.')) return ''
  const [ivPart, cipherPart] = payload.split('.')
  try {
    const keyBytes = await sha256Bytes(`encrypt:${secret}`)
    const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt'])
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlDecode(ivPart) },
      key,
      base64UrlDecode(cipherPart),
    )
    return new TextDecoder().decode(plain)
  } catch {
    return ''
  }
}

async function importHmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
}

/**
 * Create an HMAC-SHA256 signed token with embedded scope, expiry and optional claims.
 */
export async function createSignedToken(secret, scope, maxAgeMs, claims = null) {
  const payload = JSON.stringify({ s: scope, e: Date.now() + maxAgeMs, c: claims || {} })
  const encoded = base64UrlEncode(payload)
  const key = await importHmacKey(secret)
  const sig = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(encoded))))
  return `${encoded}.${sig}`
}

/**
 * Verify a signed token. Returns its payload on success, or null.
 */
export async function verifySignedToken(token, secret, scope) {
  if (!token || !secret) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [encoded, sig] = parts
  let data
  try {
    data = JSON.parse(new TextDecoder().decode(base64UrlDecode(encoded)))
  } catch {
    return null
  }
  if (!data || data.s !== scope || !Number.isFinite(data.e) || Date.now() > data.e) return null

  const key = await importHmacKey(secret)
  const expectedSig = toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(encoded))))
  if (!constantTimeEqual(sig, expectedSig)) return null
  return { scope: data.s, expires: data.e, claims: data.c || {} }
}

/**
 * Compute deterministic 32-byte HMAC digest (used for WebAuthn user handle).
 */
export async function hmacSha256Bytes(secret, message) {
  const key = await importHmacKey(secret)
  const buf = await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(message))
  return new Uint8Array(buf)
}

/**
 * Read a cookie value by exact name from the Cookie header.
 */
export function getCookie(req, name) {
  const cookieHeader = req.headers.get('Cookie') || ''
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const key = part.slice(0, idx).trim()
    if (key === name) {
      return part.slice(idx + 1).trim()
    }
  }
  return null
}

/**
 * Format a Set-Cookie header value. Omit maxAge for browser-session cookies.
 */
export function formatSetCookie(name, value, { secure, maxAge } = {}) {
  const attrs = [
    `${name}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
  ]
  if (secure) attrs.push('Secure')
  if (typeof maxAge === 'number') attrs.push(`Max-Age=${maxAge}`)
  return attrs.join('; ')
}

export function isHttpsRequest(reqUrl) {
  return new URL(reqUrl).protocol === 'https:'
}

/**
 * Verify Cloudflare Turnstile response token against official siteverify API.
 */
export async function verifyTurnstileToken(secretKey, token, remoteIp) {
  if (!secretKey || !token) return false
  const body = { secret: secretKey, response: token }
  if (remoteIp) body.remoteip = remoteIp
  let res
  try {
    res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    return false
  }
  if (!res.ok) return false
  const data = await res.json().catch(() => null)
  return Boolean(data?.success)
}
