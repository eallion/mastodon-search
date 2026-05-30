import {
  base64UrlDecode,
  base64UrlEncode,
  constantTimeEqual,
  hmacSha256Bytes,
  randomToken,
} from './utils.js'

const TEXT_ENCODER = new TextEncoder()
export const PASSWORD_ITERATIONS = 100000

export function normalizeUsername(input) {
  const username = String(input || '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{2,31}$/.test(username)) {
    return { ok: false, error: '账号名需为 3-32 位字母、数字、下划线、点或连字符，且以字母或数字开头' }
  }
  return { ok: true, username }
}

export function isRegistrationEnabled(env) {
  const raw = String(env.REGISTRATION_ENABLED ?? 'true').trim().toLowerCase()
  return !['false', '0', 'no', 'off'].includes(raw)
}

export function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    return { ok: false, error: '密码长度需为 8-200 个字符' }
  }
  return { ok: true, password }
}

export async function hashPassword(password, saltB64Url, iterations = PASSWORD_ITERATIONS) {
  const key = await crypto.subtle.importKey(
    'raw',
    TEXT_ENCODER.encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: base64UrlDecode(saltB64Url), iterations, hash: 'SHA-256' },
    key,
    256,
  )
  return base64UrlEncode(new Uint8Array(bits))
}

export async function createPasswordFields(password) {
  const salt = randomToken(16)
  const hash = await hashPassword(password, salt, PASSWORD_ITERATIONS)
  return { hash, salt, iterations: PASSWORD_ITERATIONS }
}

export async function verifyPassword(password, user) {
  if (!user?.password_hash || !user?.password_salt) return false
  const expected = await hashPassword(
    password,
    user.password_salt,
    Number(user.password_iterations) || PASSWORD_ITERATIONS,
  )
  return constantTimeEqual(expected, user.password_hash)
}

export async function getUserById(db, id) {
  if (!id) return null
  return db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first()
}

export async function getUserByUsername(db, username) {
  if (!username) return null
  return db.prepare('SELECT * FROM users WHERE username_lower = ?').bind(String(username).trim().toLowerCase()).first()
}

export async function countUsers(db) {
  const row = await db.prepare('SELECT COUNT(*) AS c FROM users').first()
  return Number(row?.c || 0)
}

export async function createUser(db, { username, password = '', role = 'user' }) {
  const now = Date.now()
  const handle = randomToken(32)
  const passwordFields = password
    ? await createPasswordFields(password)
    : { hash: '', salt: '', iterations: PASSWORD_ITERATIONS }
  await db.prepare(
    `INSERT INTO users (username, username_lower, password_hash, password_salt, password_iterations, role, webauthn_user_handle, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    username,
    username.toLowerCase(),
    passwordFields.hash,
    passwordFields.salt,
    passwordFields.iterations,
    role,
    handle,
    now,
    now,
  ).run()
  return getUserById(db, (await db.prepare('SELECT id FROM users WHERE username_lower = ?').bind(username.toLowerCase()).first())?.id)
}

export async function setUserPassword(db, userId, password) {
  const fields = await createPasswordFields(password)
  await db.prepare(
    'UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = ? WHERE id = ?',
  ).bind(fields.hash, fields.salt, fields.iterations, Date.now(), userId).run()
}

export function sessionClaims(user, method, extra = {}) {
  return {
    method,
    role: user.role,
    sub: String(user.id),
    username: user.username,
    ...extra,
  }
}

function sanitizeUsernameBase(value) {
  const cleaned = String(value || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '')
  if (cleaned.length >= 3) return cleaned.slice(0, 32)
  return `mastodon${cleaned}`
}

export async function uniqueMastodonUsername(db, account) {
  const suffix = String(account.id || '').replace(/\D/g, '').slice(-6)
  let base = sanitizeUsernameBase(account.username || String(account.acct || '').split('@')[0])
  if (base.length < 3) base = `mastodon_${base}`.slice(0, 32)
  let candidate = base
  let attempt = 0
  while (await getUserByUsername(db, candidate)) {
    attempt += 1
    const tail = attempt === 1 && suffix ? `-${suffix}` : `-${attempt}`
    candidate = `${base.slice(0, 32 - tail.length)}${tail}`
  }
  return candidate
}

export async function claimLegacyPasskeys(env, newHandle) {
  try {
    const legacyBytes = await hmacSha256Bytes(env.SESSION_SECRET, `passkey-user:${env.MASTODON_ACCOUNT || 'admin'}`)
    const legacyHandle = base64UrlEncode(legacyBytes)
    await env.DB.prepare('UPDATE passkeys SET user_id = ? WHERE user_id = ?').bind(newHandle, legacyHandle).run()
  } catch (err) {
    console.error('claimLegacyPasskeys error:', err?.message)
  }
}
