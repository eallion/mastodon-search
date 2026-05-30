import { constantTimeEqual, randomToken } from './utils.js'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const TEXT_ENCODER = new TextEncoder()

export function base32Encode(bytes) {
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return output
}

export function base32Decode(input) {
  const cleaned = String(input || '').toUpperCase().replace(/[^A-Z2-7]/g, '')
  let bits = 0
  let value = 0
  const output = []
  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch)
    if (idx === -1) continue
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return new Uint8Array(output)
}

export function generateTotpSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(20))
  return base32Encode(bytes)
}

function counterBytes(step) {
  const buf = new ArrayBuffer(8)
  const view = new DataView(buf)
  view.setUint32(0, Math.floor(step / 0x100000000), false)
  view.setUint32(4, step >>> 0, false)
  return new Uint8Array(buf)
}

async function totpCodeForStep(secret, step) {
  const key = await crypto.subtle.importKey(
    'raw',
    base32Decode(secret),
    { name: 'HMAC', hash: 'SHA-1' },
    false,
    ['sign'],
  )
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, counterBytes(step)))
  const offset = digest[digest.length - 1] & 0x0f
  const binary = ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % 1000000).padStart(6, '0')
}

export async function generateTotpCode(secret, timestamp = Date.now()) {
  const step = Math.floor(timestamp / 30000)
  return totpCodeForStep(secret, step)
}

/**
 * Verify a 6-digit TOTP code. Returns the matched time step, or null.
 */
export async function verifyTotpCode(secret, code, { window = 1, timestamp = Date.now() } = {}) {
  const normalized = String(code || '').replace(/\s+/g, '')
  if (!/^\d{6}$/.test(normalized) || !secret) return null
  const currentStep = Math.floor(timestamp / 30000)
  for (let offset = -window; offset <= window; offset++) {
    const step = currentStep + offset
    const expected = await totpCodeForStep(secret, step)
    if (constantTimeEqual(normalized, expected)) return step
  }
  return null
}

export function buildOtpAuthUri({ secret, username, issuer }) {
  const label = `${issuer}:${username}`
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  })
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`
}

export function generateRecoveryCodes(count = 10) {
  const codes = []
  for (let i = 0; i < count; i++) {
    const raw = base32Encode(crypto.getRandomValues(new Uint8Array(5)))
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`)
  }
  return codes
}

export function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '')
}

export async function hashRecoveryCode(secret, code) {
  const normalized = normalizeRecoveryCode(code)
  const key = await crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, TEXT_ENCODER.encode(normalized)))
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function replaceRecoveryCodes(db, secret, userId, codes) {
  const now = Date.now()
  const statements = [
    db.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').bind(userId),
  ]
  for (const code of codes) {
    const hash = await hashRecoveryCode(secret, code)
    statements.push(
      db.prepare('INSERT INTO user_recovery_codes (user_id, code_hash, used_at, created_at) VALUES (?, ?, NULL, ?)')
        .bind(userId, hash, now),
    )
  }
  await db.batch(statements)
}

export async function consumeRecoveryCode(db, secret, userId, code) {
  const hash = await hashRecoveryCode(secret, code)
  const row = await db.prepare(
    'SELECT id FROM user_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL',
  ).bind(userId, hash).first()
  if (!row) return false
  const res = await db.prepare(
    'UPDATE user_recovery_codes SET used_at = ? WHERE id = ? AND used_at IS NULL',
  ).bind(Date.now(), row.id).run()
  return Boolean(res?.meta?.changes)
}

export async function countUnusedRecoveryCodes(db, userId) {
  const row = await db.prepare(
    'SELECT COUNT(*) AS c FROM user_recovery_codes WHERE user_id = ? AND used_at IS NULL',
  ).bind(userId).first()
  return Number(row?.c || 0)
}
