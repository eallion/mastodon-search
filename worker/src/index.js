import { Hono } from 'hono'
import { verifyAccessJwt, isAccessConfigured } from './access.js'
import {
  claimLegacyPasskeys,
  countUsers,
  createUser,
  getUserById,
  getUserByUsername,
  isRegistrationEnabled,
  normalizeUsername,
  sessionClaims,
  setUserPassword,
  validatePassword,
  verifyPassword,
} from './auth.js'
import { registerMastodonRoutes, isMastodonLoginConfigured } from './mastodon.js'
import { syncMastodonHistoricalRange, syncMastodonIdentity } from './mastodon-sync.js'
import {
  getActiveImportJobsForUser,
  getSyncUsageSummary,
  toImportJobSummary,
} from './sync-quota.js'
import {
  buildOtpAuthUri,
  consumeRecoveryCode,
  generateRecoveryCodes,
  generateTotpSecret,
  replaceRecoveryCodes,
  verifyTotpCode,
} from './two-factor.js'
import { registerPasskeyRoutes, hasRegisteredPasskeys } from './passkeys.js'
import { searchStatuses } from './search.js'
import {
  accountMatchesFilter,
  getGlobalSyncOptions,
  getIdentitySyncOptions,
  isIndexableAccount,
  isLocalAccount,
  isPublicVisibility,
  normalizeSyncStatus,
  normalizeWebhookStatus,
  toApiItem,
  upsertStatement,
} from './status.js'
import {
  constantTimeEqual,
  createSignedToken,
  formatSetCookie,
  getCookie,
  isHttpsRequest,
  verifySignedToken,
  verifyTurnstileToken,
} from './utils.js'

const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const TURNSTILE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_SEARCH_QUERY_LENGTH = 200
const MAX_SYNC_BATCH = 200

const app = new Hono()

app.onError((err, c) => {
  console.error('Unhandled error:', err?.stack || err?.message || err)
  return c.json({ error: '服务器内部错误' }, 500)
})

app.use('/api/*', async (c, next) => {
  await next()
  if (c.res) {
    c.res.headers.set('Cache-Control', 'no-store')
    c.res.headers.set('X-Content-Type-Options', 'nosniff')
    c.res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    c.res.headers.set('X-Frame-Options', 'DENY')
    c.res.headers.set('Cross-Origin-Opener-Policy', 'same-origin-allow-popups')
  }
})

function isTurnstileConfigured(env) {
  return Boolean(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY)
}

function isPublicSearchEnabled(env) {
  const raw = String(env.PUBLIC_SEARCH ?? 'true').trim().toLowerCase()
  return !['false', '0', 'no', 'off'].includes(raw)
}

async function isTurnstileReady(c) {
  if (!isTurnstileConfigured(c.env)) return true
  const passToken = getCookie(c.req.raw, 'turnstile_pass')
  return Boolean(await verifySignedToken(passToken, c.env.SESSION_SECRET, 'turnstile'))
}

async function getSession(c) {
  const token = getCookie(c.req.raw, 'session')
  return verifySignedToken(token, c.env.SESSION_SECRET, 'session')
}

async function getSessionUser(c) {
  const session = await getSession(c)
  if (!session) return null
  const userId = Number(session.claims?.sub)
  if (!Number.isFinite(userId)) return null
  const user = await getUserById(c.env.DB, userId)
  return user ? { session, user } : null
}

async function requireUser(c, next) {
  const current = await getSessionUser(c)
  if (!current) {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  c.set('user', current.user)
  c.set('session', current.session)
  await next()
}

async function requireAccess(c, next) {
  if (!isAccessConfigured(c.env)) {
    return next()
  }
  const result = await verifyAccessJwt(c.req.raw, c.env)
  if (!result.payload) {
    return c.json({ error: result.error || 'Cloudflare Access required' }, 403)
  }
  c.set('accessIdentity', result.payload)
  await next()
}

async function requireSyncKey(c, next) {
  if (!c.env.BACKFILL_KEY) return c.json({ error: 'Not Found' }, 404)
  const auth = c.req.header('Authorization') || ''
  if (!constantTimeEqual(auth, `Bearer ${c.env.BACKFILL_KEY}`)) {
    return c.json({ error: 'Unauthorized' }, 401)
  }
  await next()
}

function noStoreJson(c, data, status = 200) {
  return c.json(data, status, { 'Cache-Control': 'no-store' })
}

function clientIp(c) {
  return c.req.header('CF-Connecting-IP') || c.req.header('X-Forwarded-For')?.split(',')[0]?.trim() || ''
}

async function checkTurnstileForAuth(c, turnstileToken) {
  if (await isTurnstileReady(c)) return { ok: true, passCookie: null }
  if (!turnstileToken) {
    return {
      ok: false,
      response: noStoreJson(c, { error: '人机验证已失效，请重新验证', code: 'TURNSTILE_REQUIRED' }, 401),
    }
  }
  const valid = await verifyTurnstileToken(c.env.TURNSTILE_SECRET_KEY, turnstileToken, clientIp(c))
  if (!valid) {
    return {
      ok: false,
      response: noStoreJson(c, { error: '人机验证失败', code: 'TURNSTILE_FAILED' }, 401),
    }
  }
  const passToken = await createSignedToken(c.env.SESSION_SECRET, 'turnstile', TURNSTILE_TTL_MS)
  return {
    ok: true,
    passCookie: formatSetCookie('turnstile_pass', passToken, { secure: isHttpsRequest(c.req.url) }),
  }
}

async function sessionResponse(c, user, method, claimsExtra, extraCookies = []) {
  const secure = isHttpsRequest(c.req.url)
  const sessionToken = await createSignedToken(
    c.env.SESSION_SECRET,
    'session',
    SESSION_TTL_MS,
    sessionClaims(user, method, claimsExtra),
  )
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  })
  headers.append('Set-Cookie', formatSetCookie('session', sessionToken, { secure, maxAge: Math.floor(SESSION_TTL_MS / 1000) }))
  for (const cookie of extraCookies) {
    if (cookie) headers.append('Set-Cookie', cookie)
  }
  return new Response(JSON.stringify({
    success: true,
    role: user.role,
    method,
    username: user.username,
  }), { status: 200, headers })
}

// Public config
app.get('/api/config', async (c) => {
  let registrationOpen = isRegistrationEnabled(c.env)
  if (!registrationOpen) {
    try {
      registrationOpen = (await countUsers(c.env.DB)) === 0
    } catch {}
  }
  return noStoreJson(c, {
    instance: c.env.MASTODON_INSTANCE || '',
    account: c.env.MASTODON_ACCOUNT || '',
    turnstileSiteKey: c.env.TURNSTILE_SITE_KEY || '',
    turnstileEnabled: isTurnstileConfigured(c.env),
    mastodonLoginEnabled: isMastodonLoginConfigured(c.env),
    publicSearch: isPublicSearchEnabled(c.env),
    registrationEnabled: registrationOpen,
  })
})

// Auth status check (public; unauthenticated visitors are allowed unless PUBLIC_SEARCH=false)
app.get('/api/auth', async (c) => {
  try {
    const [current, turnstileVerified, hasPasskeys, userCount] = await Promise.all([
      getSessionUser(c),
      isTurnstileReady(c),
      hasRegisteredPasskeys(c.env.DB),
      countUsers(c.env.DB).catch(() => 0),
    ])
    return noStoreJson(c, {
      authenticated: Boolean(current),
      role: current?.user?.role || null,
      method: current?.session?.claims?.method || null,
      username: current?.user?.username || null,
      hasPassword: Boolean(current?.user?.password_hash),
      acct: current?.session?.claims?.acct || null,
      turnstileVerified,
      hasPasskeys,
      mastodonLoginEnabled: isMastodonLoginConfigured(c.env),
      publicSearch: isPublicSearchEnabled(c.env),
      registrationEnabled: isRegistrationEnabled(c.env) || userCount === 0,
      twoFactorEnabled: Boolean(current?.user?.totp_enabled),
    }, 200)
  } catch (err) {
    console.error('auth status error:', err?.message)
    return noStoreJson(c, { error: '读取登录状态失败' }, 500)
  }
})

// Turnstile verification -> browser session cookie
app.post('/api/auth/turnstile', async (c) => {
  try {
    if (!isTurnstileConfigured(c.env)) {
      return noStoreJson(c, { success: true })
    }
    const body = await c.req.json().catch(() => null)
    const turnstileToken = body?.turnstile_token
    if (!turnstileToken) return noStoreJson(c, { error: '缺少人机验证令牌' }, 400)

    const valid = await verifyTurnstileToken(c.env.TURNSTILE_SECRET_KEY, turnstileToken, clientIp(c))
    if (!valid) return noStoreJson(c, { error: '人机验证未通过，请重试' }, 401)

    const passToken = await createSignedToken(c.env.SESSION_SECRET, 'turnstile', TURNSTILE_TTL_MS)
    const secure = isHttpsRequest(c.req.url)
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    })
    headers.append('Set-Cookie', formatSetCookie('turnstile_pass', passToken, { secure }))
    return new Response(JSON.stringify({ success: true }), { status: 200, headers })
  } catch (err) {
    console.error('turnstile verify error:', err?.message)
    return noStoreJson(c, { error: '人机验证服务异常' }, 500)
  }
})

// Register local account (first registered account becomes admin)
app.post('/api/auth/register', async (c) => {
  try {
    if (!isRegistrationEnabled(c.env) && (await countUsers(c.env.DB)) > 0) {
      return noStoreJson(c, { error: '当前已关闭注册', code: 'REGISTRATION_DISABLED' }, 403)
    }
    const body = await c.req.json().catch(() => null)
    const usernameCheck = normalizeUsername(body?.username)
    if (!usernameCheck.ok) return noStoreJson(c, { error: usernameCheck.error }, 400)
    const passwordCheck = validatePassword(body?.password)
    if (!passwordCheck.ok) return noStoreJson(c, { error: passwordCheck.error }, 400)

    const turnstile = await checkTurnstileForAuth(c, body?.turnstile_token)
    if (!turnstile.ok) return turnstile.response

    const existing = await getUserByUsername(c.env.DB, usernameCheck.username)
    if (existing) return noStoreJson(c, { error: '账号名已存在' }, 409)

    const isFirstUser = (await countUsers(c.env.DB)) === 0
    const user = await createUser(c.env.DB, {
      username: usernameCheck.username,
      password: passwordCheck.password,
      role: isFirstUser ? 'admin' : 'user',
    })
    if (isFirstUser) await claimLegacyPasskeys(c.env, user.webauthn_user_handle)
    return sessionResponse(c, user, 'password', {}, [turnstile.passCookie])
  } catch (err) {
    console.error('register error:', err?.message)
    return noStoreJson(c, { error: '注册失败，请稍后重试' }, 500)
  }
})

// Username + password login
app.post('/api/auth', async (c) => {
  try {
    const body = await c.req.json().catch(() => null)
    const username = String(body?.username || '').trim()
    const password = body?.password
    if (!username || !password) {
      return noStoreJson(c, { error: '请输入账号和密码' }, 400)
    }

    const turnstile = await checkTurnstileForAuth(c, body?.turnstile_token)
    if (!turnstile.ok) return turnstile.response

    const user = await getUserByUsername(c.env.DB, username)
    const passwordMatches = user ? await verifyPassword(password, user) : false
    if (!user || !passwordMatches) {
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      })
      if (turnstile.passCookie) headers.append('Set-Cookie', turnstile.passCookie)
      return new Response(JSON.stringify({ error: '账号或密码错误' }), { status: 401, headers })
    }

    if (user.totp_enabled) {
      const challengeToken = await createSignedToken(c.env.SESSION_SECRET, '2fa', 5 * 60 * 1000, {
        sub: String(user.id),
        method: 'password',
      })
      const headers = new Headers({
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
      })
      if (turnstile.passCookie) headers.append('Set-Cookie', turnstile.passCookie)
      return new Response(JSON.stringify({
        error: '请输入两步验证码',
        code: 'TWO_FACTOR_REQUIRED',
        challengeToken,
      }), { status: 401, headers })
    }

    return sessionResponse(c, user, 'password', {}, [turnstile.passCookie])
  } catch (err) {
    console.error('password login error:', err?.message)
    return noStoreJson(c, { error: '登录失败，请稍后重试' }, 500)
  }
})

// Per-identity sync options (override Cloudflare Build variable defaults)
app.put('/api/auth/identities/:id/sync-options', requireUser, async (c) => {
  try {
    const user = c.get('user')
    const identityId = Number.parseInt(c.req.param('id'), 10)
    if (!Number.isFinite(identityId)) return noStoreJson(c, { error: '无效的绑定账号' }, 400)
    const body = await c.req.json().catch(() => null)
    if (typeof body?.sync_reblogs !== 'boolean' || typeof body?.sync_replies !== 'boolean') {
      return noStoreJson(c, { error: 'sync_reblogs 和 sync_replies 必须是布尔值' }, 400)
    }
    const res = await c.env.DB.prepare(
      `UPDATE user_identities
       SET sync_reblogs = ?, sync_replies = ?, updated_at = ?
       WHERE id = ? AND user_id = ?`,
    ).bind(body.sync_reblogs ? 1 : 0, body.sync_replies ? 1 : 0, Date.now(), identityId, user.id).run()
    if (!res?.meta?.changes) return noStoreJson(c, { error: '未找到绑定的 Mastodon 账号' }, 404)
    return noStoreJson(c, {
      success: true,
      syncReblogs: body.sync_reblogs,
      syncReplies: body.sync_replies,
    })
  } catch (err) {
    console.error('update identity sync options error:', err?.message)
    return noStoreJson(c, { error: '更新同步选项失败' }, 500)
  }
})

// Manually import/sync statuses for a bound Mastodon identity
app.post('/api/auth/identities/:id/sync', requireUser, async (c) => {
  let identityId = null
  try {
    const user = c.get('user')
    identityId = Number.parseInt(c.req.param('id'), 10)
    if (!Number.isFinite(identityId)) return noStoreJson(c, { error: '无效的绑定账号' }, 400)
    const identity = await c.env.DB.prepare(
      'SELECT * FROM user_identities WHERE id = ? AND user_id = ?',
    ).bind(identityId, user.id).first()
    if (!identity) return noStoreJson(c, { error: '未找到绑定的 Mastodon 账号' }, 404)
    if (!identity.access_token_encrypted || !identity.indexable) {
      return noStoreJson(c, { error: '该 Mastodon 账号未授权同步或未开启搜索索引，请重新绑定 Mastodon 账号' }, 400)
    }
    if (identity.last_sync_at && Date.now() - Number(identity.last_sync_at) < 2000) {
      return noStoreJson(c, { error: '同步过于频繁，请稍后再试' }, 429)
    }

    const body = await c.req.json().catch(() => null)
    const fromDate = typeof body?.from_date === 'string' ? body.from_date.trim() : ''
    const toDate = typeof body?.to_date === 'string' ? body.to_date.trim() : ''
    const hasLimit = body?.limit !== undefined && body?.limit !== null && String(body.limit).trim() !== ''
    const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
    if (fromDate && !isDate(fromDate)) return noStoreJson(c, { error: '开始日期格式无效' }, 400)
    if (toDate && !isDate(toDate)) return noStoreJson(c, { error: '结束日期格式无效' }, 400)
    if (fromDate && toDate && fromDate > toDate) return noStoreJson(c, { error: '开始日期不能晚于结束日期' }, 400)

    const rawMode = typeof body?.mode === 'string' ? body.mode.trim() : ''
    const mode = rawMode || (fromDate || toDate || hasLimit ? 'count' : 'history')
    if (!['budget', 'count', 'history'].includes(mode)) {
      return noStoreJson(c, { error: '导入策略无效' }, 400)
    }

    let maxStatuses = mode === 'budget' ? 0 : 500
    if (hasLimit) {
      maxStatuses = Number.parseInt(String(body.limit), 10)
      const maxAllowed = mode === 'budget' ? 2000 : 500
      if (!Number.isFinite(maxStatuses) || maxStatuses < 1 || maxStatuses > maxAllowed) {
        return noStoreJson(c, { error: `同步条数需为 1-${maxAllowed} 的整数` }, 400)
      }
    }

    const customMode = mode === 'budget' || mode === 'count'
    const result = customMode
      ? await syncMastodonHistoricalRange(c.env, identity, {
        fromDate,
        toDate,
        maxStatuses,
        mode: mode === 'budget' ? 'budget' : 'range',
        resume: body?.resume !== false,
        restart: Boolean(body?.restart),
      })
      : await syncMastodonIdentity(c.env, identity, { maxPages: 2 })
    if (result.skipped === true) {
      return noStoreJson(c, { error: 'Mastodon 授权信息无效，请重新绑定 Mastodon 账号' }, 400)
    }
    const updated = await c.env.DB.prepare('SELECT * FROM user_identities WHERE id = ?').bind(identity.id).first()
    const syncUsage = await getSyncUsageSummary(c.env.DB, c.env)
    return noStoreJson(c, {
      success: true,
      mode: mode === 'budget' ? 'budget' : (mode === 'count' ? 'range' : 'history'),
      synced: result.synced,
      inserted: result.inserted || 0,
      updated: result.updated || 0,
      skipped: result.skipped || 0,
      rowsWritten: result.rowsWritten || 0,
      pages: result.pages,
      scanned: result.scanned || 0,
      reachedLimit: Boolean(result.reachedLimit),
      truncated: Boolean(result.truncated),
      budgetReached: Boolean(result.budgetReached),
      budgetRemaining: result.budgetRemaining === null || result.budgetRemaining === undefined ? syncUsage.remaining : result.budgetRemaining,
      jobStatus: result.jobStatus || null,
      activeJob: result.activeJob || null,
      syncUsage,
      historyComplete: Boolean(updated?.history_complete),
      lastSyncAt: updated?.last_sync_at || null,
    })
  } catch (err) {
    const upstreamStatus = Number(err?.status) || 0
    const detail = String(err?.message || '').slice(0, 300)
    console.error(`manual mastodon sync error (identity=${identityId}):`, upstreamStatus || '', detail, err?.stack || '')
    if (detail === 'Invalid date range') {
      return noStoreJson(c, { error: '日期范围无效' }, 400)
    }
    if (upstreamStatus === 401 || upstreamStatus === 403) {
      return noStoreJson(c, { error: 'Mastodon 授权已失效，请重新绑定 Mastodon 账号', detail }, 502)
    }
    if (upstreamStatus === 404) {
      return noStoreJson(c, { error: 'Mastodon 账号或嘟文不存在', detail }, 502)
    }
    if (upstreamStatus === 429) {
      return noStoreJson(c, { error: 'Mastodon API 限流，请稍后再试', detail }, 429)
    }
    if (upstreamStatus || /Mastodon statuses API/i.test(detail)) {
      return noStoreJson(c, { error: `Mastodon API 请求失败${upstreamStatus ? ` (HTTP ${upstreamStatus})` : ''}`, detail }, 502)
    }
    if (err?.name === 'TimeoutError' || /aborted|timeout/i.test(detail)) {
      return noStoreJson(c, { error: 'Mastodon API 请求超时，请稍后重试', detail }, 504)
    }
    if (/no such (column|table)|D1_ERROR/i.test(detail)) {
      return noStoreJson(c, { error: '数据库结构或写入异常，请检查部署日志确认 migrations 已应用', detail }, 500)
    }
    return noStoreJson(c, { error: '同步历史嘟文失败，请稍后重试', detail }, 500)
  }
})

// Complete password login with TOTP or a recovery code
app.post('/api/auth/2fa/verify', async (c) => {
  try {
    const body = await c.req.json().catch(() => null)
    const challenge = await verifySignedToken(body?.challenge_token, c.env.SESSION_SECRET, '2fa')
    if (!challenge) return noStoreJson(c, { error: '两步验证会话已过期，请重新登录' }, 401)
    const user = await getUserById(c.env.DB, Number(challenge.claims?.sub))
    if (!user || !user.totp_enabled) return noStoreJson(c, { error: '两步验证不可用' }, 401)
    const code = String(body?.code || '').trim()
    let verified = false
    const step = await verifyTotpCode(user.totp_secret, code)
    if (step && step > Number(user.totp_last_step || 0)) {
      await c.env.DB.prepare('UPDATE users SET totp_last_step = ?, updated_at = ? WHERE id = ?')
        .bind(step, Date.now(), user.id).run()
      verified = true
    } else if (await consumeRecoveryCode(c.env.DB, c.env.SESSION_SECRET, user.id, code)) {
      verified = true
    }
    if (!verified) return noStoreJson(c, { error: '两步验证码或恢复码无效' }, 401)
    return sessionResponse(c, user, 'password', {}, [])
  } catch (err) {
    console.error('2fa verify error:', err?.message)
    return noStoreJson(c, { error: '两步验证失败' }, 500)
  }
})

// Change local account username
app.put('/api/auth/username', requireUser, async (c) => {
  try {
    const user = c.get('user')
    const body = await c.req.json().catch(() => null)
    const check = normalizeUsername(body?.username)
    if (!check.ok) return noStoreJson(c, { error: check.error }, 400)
    if (user.password_hash) {
      const ok = await verifyPassword(body?.current_password || '', user)
      if (!ok) return noStoreJson(c, { error: '当前密码错误' }, 401)
    }
    const existing = await getUserByUsername(c.env.DB, check.username)
    if (existing && Number(existing.id) !== Number(user.id)) {
      return noStoreJson(c, { error: '账号名已存在' }, 409)
    }
    await c.env.DB.prepare('UPDATE users SET username = ?, username_lower = ?, updated_at = ? WHERE id = ?')
      .bind(check.username, check.username.toLowerCase(), Date.now(), user.id).run()
    return noStoreJson(c, { success: true, username: check.username })
  } catch (err) {
    console.error('change username error:', err?.message)
    return noStoreJson(c, { error: '修改账号名失败' }, 500)
  }
})

// Begin TOTP 2FA setup (returns secret and otpauth URI)
app.post('/api/auth/2fa/setup', requireUser, async (c) => {
  try {
    const user = c.get('user')
    if (user.totp_enabled) return noStoreJson(c, { error: '两步验证已启用' }, 409)
    const secret = generateTotpSecret()
    await c.env.DB.prepare(
      'UPDATE users SET totp_secret = ?, totp_enabled = 0, totp_last_step = 0, updated_at = ? WHERE id = ?',
    ).bind(secret, Date.now(), user.id).run()
    const issuer = c.env.MASTODON_INSTANCE ? `Mastodon Search (${c.env.MASTODON_INSTANCE})` : 'Mastodon Search'
    return noStoreJson(c, {
      secret,
      otpauthUri: buildOtpAuthUri({ secret, username: user.username, issuer }),
    })
  } catch (err) {
    console.error('2fa setup error:', err?.message)
    return noStoreJson(c, { error: '初始化两步验证失败' }, 500)
  }
})

// Confirm TOTP code and enable 2FA; recovery codes are returned once
app.post('/api/auth/2fa/enable', requireUser, async (c) => {
  try {
    const user = c.get('user')
    if (user.totp_enabled) return noStoreJson(c, { error: '两步验证已启用' }, 409)
    if (!user.totp_secret) return noStoreJson(c, { error: '请先初始化两步验证' }, 400)
    const body = await c.req.json().catch(() => null)
    const step = await verifyTotpCode(user.totp_secret, body?.code)
    if (!step) return noStoreJson(c, { error: '验证码无效' }, 400)
    const recoveryCodes = generateRecoveryCodes(10)
    await c.env.DB.prepare(
      'UPDATE users SET totp_enabled = 1, totp_last_step = ?, updated_at = ? WHERE id = ?',
    ).bind(step, Date.now(), user.id).run()
    await replaceRecoveryCodes(c.env.DB, c.env.SESSION_SECRET, user.id, recoveryCodes)
    return noStoreJson(c, { success: true, recoveryCodes })
  } catch (err) {
    console.error('2fa enable error:', err?.message)
    return noStoreJson(c, { error: '启用两步验证失败' }, 500)
  }
})

// Disable 2FA: requires password when set and a valid TOTP/recovery code
app.post('/api/auth/2fa/disable', requireUser, async (c) => {
  try {
    const user = c.get('user')
    if (!user.totp_enabled) return noStoreJson(c, { error: '两步验证未启用' }, 400)
    const body = await c.req.json().catch(() => null)
    if (user.password_hash) {
      const ok = await verifyPassword(body?.password || '', user)
      if (!ok) return noStoreJson(c, { error: '当前密码错误' }, 401)
    }
    const code = String(body?.code || '').trim()
    const step = await verifyTotpCode(user.totp_secret, code)
    const recoveryOk = step ? false : await consumeRecoveryCode(c.env.DB, c.env.SESSION_SECRET, user.id, code)
    if (!step && !recoveryOk) return noStoreJson(c, { error: '两步验证码或恢复码无效' }, 400)
    await c.env.DB.batch([
      c.env.DB.prepare('UPDATE users SET totp_enabled = 0, totp_secret = ?, totp_last_step = 0, updated_at = ? WHERE id = ?')
        .bind('', Date.now(), user.id),
      c.env.DB.prepare('DELETE FROM user_recovery_codes WHERE user_id = ?').bind(user.id),
    ])
    return noStoreJson(c, { success: true })
  } catch (err) {
    console.error('2fa disable error:', err?.message)
    return noStoreJson(c, { error: '关闭两步验证失败' }, 500)
  }
})

// Set or change password for the current account
app.put('/api/auth/password', requireUser, async (c) => {
  try {
    const user = c.get('user')
    const body = await c.req.json().catch(() => null)
    const newPasswordCheck = validatePassword(body?.new_password)
    if (!newPasswordCheck.ok) return noStoreJson(c, { error: newPasswordCheck.error }, 400)
    if (user.password_hash) {
      const ok = await verifyPassword(body?.current_password || '', user)
      if (!ok) return noStoreJson(c, { error: '当前密码错误' }, 401)
    }
    await setUserPassword(c.env.DB, user.id, newPasswordCheck.password)
    return noStoreJson(c, { success: true })
  } catch (err) {
    console.error('change password error:', err?.message)
    return noStoreJson(c, { error: '修改密码失败' }, 500)
  }
})

// List identities bound to the current account
app.get('/api/auth/identities', requireUser, async (c) => {
  try {
    const user = c.get('user')
    const { results } = await c.env.DB.prepare(
      `SELECT id, provider, instance, acct, username, avatar, indexable, token_scope,
              history_complete, last_sync_at, last_login_at,
              sync_reblogs, sync_replies,
              CASE WHEN access_token_encrypted != '' THEN 1 ELSE 0 END AS has_token
       FROM user_identities WHERE user_id = ? ORDER BY id ASC`,
    ).bind(user.id).all()
    const defaults = getGlobalSyncOptions(c.env)
    const jobsByIdentity = await getActiveImportJobsForUser(c.env.DB, user.id)
    const syncUsage = await getSyncUsageSummary(c.env.DB, c.env)
    return noStoreJson(c, {
      defaults: {
        syncReblogs: defaults.syncReblogs,
        syncReplies: defaults.syncReplies,
      },
      syncUsage,
      identities: (results || []).map((row) => {
        const effective = getIdentitySyncOptions(row, c.env)
        return {
          id: row.id,
          provider: row.provider,
          instance: row.instance,
          acct: row.acct,
          username: row.username,
          avatar: row.avatar || '',
          indexable: Boolean(row.indexable),
          tokenScope: row.token_scope,
          historyComplete: Boolean(row.history_complete),
          syncAvailable: Boolean(row.has_token),
          syncReblogs: effective.syncReblogs,
          syncReplies: effective.syncReplies,
          syncOptionsOverridden: row.sync_reblogs !== null || row.sync_replies !== null,
          lastSyncAt: row.last_sync_at || null,
          lastLoginAt: row.last_login_at || null,
          activeJob: toImportJobSummary(jobsByIdentity.get(row.id)),
        }
      }),
    })
  } catch (err) {
    console.error('list identities error:', err?.message)
    return noStoreJson(c, { error: '读取绑定账号失败' }, 500)
  }
})

// Logout (clears only session, keeps turnstile_pass valid for the browser session)
app.delete('/api/auth', async (c) => {
  const secure = isHttpsRequest(c.req.url)
  const turnstileVerified = await isTurnstileReady(c)
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  })
  headers.append('Set-Cookie', formatSetCookie('session', '', { secure, maxAge: 0 }))
  return new Response(JSON.stringify({ success: true, turnstileVerified }), { status: 200, headers })
})

// Mastodon OAuth login / account binding
registerMastodonRoutes(app)

// PassKey routes: every signed-in user manages their own passkeys
registerPasskeyRoutes(app, { requireAuth: requireUser, isTurnstileReady })

// Public (or login-gated) search & latest statuses feed
app.get('/api/search', async (c) => {
  try {
    if (!isPublicSearchEnabled(c.env)) {
      const current = await getSessionUser(c)
      if (!current) {
        return noStoreJson(c, { error: '请先登录后再搜索', code: 'LOGIN_REQUIRED' }, 401)
      }
    }
    const q = (c.req.query('q') || '').trim()
    if (q.length > MAX_SEARCH_QUERY_LENGTH) {
      return noStoreJson(c, { error: '搜索关键词过长' }, 400)
    }
    const parsedLimit = Number.parseInt(c.req.query('limit') || '20', 10)
    const limit = Math.min(Math.max(Number.isFinite(parsedLimit) ? parsedLimit : 20, 1), 100)
    const cursor = c.req.query('cursor') || ''
    const result = await searchStatuses(c.env.DB, q, { limit, cursor })
    const items = result.rows.map((row) => toApiItem(row, c.env))
    return noStoreJson(c, {
      items,
      total: result.total,
      hasMore: result.hasMore,
      nextCursor: result.nextCursor,
      query: result.query,
    })
  } catch (err) {
    if (err?.status === 400) return noStoreJson(c, { error: '分页游标无效' }, 400)
    console.error('search error:', err?.message)
    return noStoreJson(c, { error: '搜索失败' }, 500)
  }
})

// Mastodon webhook receiver
app.post('/api/webhook', async (c) => {
  if (!c.env.WEBHOOK_SECRET) {
    return noStoreJson(c, { error: 'Webhook secret not configured' }, 503)
  }
  const signature = c.req.header('X-Hub-Signature')
  if (!signature) return noStoreJson(c, { error: 'Missing signature' }, 401)

  const body = await c.req.text()
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(c.env.WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const expectedSig = 'sha256=' + Array.from(
    new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body))),
  ).map((b) => b.toString(16).padStart(2, '0')).join('')
  if (!constantTimeEqual(signature.trim().toLowerCase(), expectedSig)) {
    return noStoreJson(c, { error: 'Invalid signature' }, 401)
  }

  let data
  try {
    data = JSON.parse(body)
  } catch {
    return noStoreJson(c, { error: 'Invalid JSON' }, 400)
  }
  const event = data?.event
  const raw = data?.object ?? data?.payload
  if (!raw) return noStoreJson(c, { ok: true })

  const db = c.env.DB

  if (event === 'status.deleted') {
    const id = typeof raw === 'string' ? raw : raw?.id
    if (id) await db.prepare('DELETE FROM statuses WHERE mastodon_id = ?').bind(String(id)).run()
    return noStoreJson(c, { ok: true })
  }

  if (event !== 'status.created' && event !== 'status.updated') {
    return noStoreJson(c, { ok: true })
  }

  const normalized = normalizeWebhookStatus(raw, c.env)
  if (!normalized) {
    if (
      event === 'status.updated' &&
      raw &&
      typeof raw === 'object' &&
      raw.id &&
      isLocalAccount(raw.account || {}, c.env) &&
      accountMatchesFilter(raw.account || {}, c.env) &&
      (!isPublicVisibility(raw.visibility) ||
        !isPublicVisibility(raw.reblog?.visibility || raw.visibility) ||
        (!getGlobalSyncOptions(c.env).syncReblogs && Boolean(raw.reblog)) ||
        (!getGlobalSyncOptions(c.env).syncReplies && Boolean(raw.in_reply_to_id || raw.reblog?.in_reply_to_id)) ||
        !isIndexableAccount(raw.account || {}))
    ) {
      await db.prepare('DELETE FROM statuses WHERE mastodon_id = ?').bind(String(raw.id)).run()
    }
    return noStoreJson(c, { ok: true })
  }

  await upsertStatement(db, normalized).run()
  return noStoreJson(c, { ok: true })
})

// Sync endpoints (Cloudflare Access Service Auth when configured + BACKFILL_KEY)
app.use('/api/sync/*', requireAccess)

app.post('/api/sync/start', requireSyncKey, async (c) => {
  return noStoreJson(c, {
    run_id: crypto.randomUUID(),
    started_at: new Date().toISOString(),
  })
})

app.post('/api/sync/batch', requireSyncKey, async (c) => {
  const body = await c.req.json().catch(() => null)
  const statuses = body?.statuses
  const runId = typeof body?.run_id === 'string' ? body.run_id : ''
  if (!Array.isArray(statuses) || statuses.length === 0) {
    return noStoreJson(c, { error: 'No statuses' }, 400)
  }
  if (statuses.length > MAX_SYNC_BATCH) {
    return noStoreJson(c, { error: 'Too many statuses in batch' }, 400)
  }
  const rows = []
  for (const item of statuses) {
    const row = normalizeSyncStatus(item)
    if (!row) return noStoreJson(c, { error: 'Invalid status entry' }, 400)
    rows.push(row)
  }
  const db = c.env.DB
  const statements = rows.map((row) => upsertStatement(db, row, runId))
  await db.batch(statements)
  return noStoreJson(c, { inserted: rows.length })
})

app.post('/api/sync/commit', requireSyncKey, async (c) => {
  const body = await c.req.json().catch(() => null)
  const runId = typeof body?.run_id === 'string' ? body.run_id : ''
  const startedAt = typeof body?.started_at === 'string' ? body.started_at : ''
  if (!runId || !startedAt || Number.isNaN(Date.parse(startedAt))) {
    return noStoreJson(c, { error: 'Invalid sync commit' }, 400)
  }
  const res = await c.env.DB.prepare(
    'DELETE FROM statuses WHERE sync_run_id != ? AND raw_date < ?',
  ).bind(runId, startedAt).run()
  return noStoreJson(c, { deleted: Number(res?.meta?.changes || 0) })
})

// Health
app.get('/health', (c) => noStoreJson(c, { ok: true }))

app.notFound((c) => {
  if (c.req.path.startsWith('/api/')) {
    return c.json({ error: 'Not Found' }, 404)
  }
  return c.text('Not Found', 404)
})

export { app }

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
}
