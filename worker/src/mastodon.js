import {
  claimLegacyPasskeys,
  countUsers,
  createUser,
  getUserById,
  isRegistrationEnabled,
  sessionClaims,
  uniqueMastodonUsername,
} from './auth.js'
import {
  constantTimeEqual,
  createPkcePair,
  createSignedToken,
  encryptSecret,
  formatSetCookie,
  getCookie,
  isHttpsRequest,
  randomToken,
  verifySignedToken,
} from './utils.js'

const OAUTH_COOKIE = 'mastodon_oauth'
const OAUTH_TTL_MS = 10 * 60 * 1000
const SESSION_TTL_MS = 24 * 60 * 60 * 1000

export function isMastodonLoginConfigured(env) {
  return Boolean(env.MASTODON_INSTANCE && env.MASTODON_CLIENT_ID && env.MASTODON_CLIENT_SECRET)
}

export function instanceBaseUrl(env) {
  const raw = String(env.MASTODON_INSTANCE || '').trim().replace(/\/+$/, '')
  if (!raw) return ''
  return raw.startsWith('http://') || raw.startsWith('https://') ? raw : `https://${raw}`
}

export function callbackUrl(c, env) {
  const configured = String(env.MASTODON_REDIRECT_URI || '').trim()
  if (configured) return configured
  return `${new URL(c.req.url).origin}/api/auth/mastodon/callback`
}

function redirectError(c, message) {
  return c.redirect(`/?auth_error=${encodeURIComponent(message)}`, 302)
}

export function registerMastodonRoutes(app) {
  app.get('/api/auth/mastodon/start', async (c) => {
    if (!isMastodonLoginConfigured(c.env)) {
      return c.json({ error: 'Mastodon 登录未配置' }, 503)
    }
    const base = instanceBaseUrl(c.env)
    const state = randomToken(24)
    const { verifier, challenge } = await createPkcePair()
    const redirectUri = callbackUrl(c, c.env)

    let linkUserId = null
    try {
      const session = await verifySignedToken(getCookie(c.req.raw, 'session'), c.env.SESSION_SECRET, 'session')
      if (session?.claims?.sub) {
        const user = await getUserById(c.env.DB, Number(session.claims.sub))
        if (user) linkUserId = user.id
      }
    } catch {}

    const cookieClaims = { state, verifier, redirectUri }
    if (linkUserId) cookieClaims.linkUserId = linkUserId
    const cookieValue = await createSignedToken(c.env.SESSION_SECRET, 'mastodon_oauth', OAUTH_TTL_MS, cookieClaims)
    const url = new URL('/oauth/authorize', base)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', c.env.MASTODON_CLIENT_ID)
    url.searchParams.set('redirect_uri', redirectUri)
    url.searchParams.set('scope', c.env.MASTODON_OAUTH_SCOPE || 'profile read:statuses')
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
    const secure = isHttpsRequest(c.req.url)
    return new Response(null, {
      status: 302,
      headers: {
        Location: url.toString(),
        'Set-Cookie': formatSetCookie(OAUTH_COOKIE, cookieValue, { secure, maxAge: Math.floor(OAUTH_TTL_MS / 1000) }),
      },
    })
  })

  app.get('/api/auth/mastodon/callback', async (c) => {
    if (!isMastodonLoginConfigured(c.env)) {
      return redirectError(c, 'Mastodon 登录未配置')
    }
    const secure = isHttpsRequest(c.req.url)
    const clearOauthCookie = formatSetCookie(OAUTH_COOKIE, '', { secure, maxAge: 0 })
    const error = c.req.query('error')
    if (error) {
      return new Response(null, {
        status: 302,
        headers: { Location: `/?auth_error=${encodeURIComponent('Mastodon 授权被取消或失败')}`, 'Set-Cookie': clearOauthCookie },
      })
    }
    const code = c.req.query('code')
    const state = c.req.query('state')
    if (!code || !state) return redirectError(c, 'Mastodon 回调参数不完整')

    const cookieValue = getCookie(c.req.raw, OAUTH_COOKIE)
    const saved = await verifySignedToken(cookieValue, c.env.SESSION_SECRET, 'mastodon_oauth')
    if (!saved) return redirectError(c, 'Mastodon 登录会话已过期，请重试')
    if (!saved.claims?.state || !constantTimeEqual(String(saved.claims.state), state)) {
      return redirectError(c, 'Mastodon OAuth state 校验失败')
    }

    const base = instanceBaseUrl(c.env)
    const redirectUri = saved.claims.redirectUri || callbackUrl(c, c.env)
    let tokenData = null
    try {
      const tokenRes = await fetch(`${base}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          client_id: c.env.MASTODON_CLIENT_ID,
          client_secret: c.env.MASTODON_CLIENT_SECRET,
          redirect_uri: redirectUri,
          code_verifier: saved.claims.verifier,
        }),
        signal: AbortSignal.timeout(10000),
      })
      tokenData = await tokenRes.json().catch(() => null)
      if (!tokenRes.ok || !tokenData?.access_token) {
        return redirectError(c, 'Mastodon 授权码交换失败')
      }
    } catch {
      return redirectError(c, '无法连接 Mastodon 实例')
    }

    let account = null
    try {
      const profileRes = await fetch(`${base}/api/v1/accounts/verify_credentials`, {
        headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(10000),
      })
      account = await profileRes.json().catch(() => null)
      if (!profileRes.ok || !account?.id) {
        return redirectError(c, '无法读取 Mastodon 账号信息')
      }
    } catch {
      return redirectError(c, '无法验证 Mastodon 账号')
    }

    const instanceHost = new URL(base).hostname
    const domain = account.domain || ''
    if (domain && String(domain).toLowerCase() !== instanceHost.toLowerCase()) {
      return redirectError(c, '只允许配置实例上的账号登录')
    }
    const acct = account.acct || account.username || ''
    if (acct.includes('@') && !acct.toLowerCase().endsWith(`@${instanceHost.toLowerCase()}`)) {
      return redirectError(c, '只允许配置实例上的账号登录')
    }

    const db = c.env.DB
    const existingIdentity = await db.prepare(
      "SELECT * FROM user_identities WHERE provider = 'mastodon' AND instance = ? AND provider_account_id = ?",
    ).bind(instanceHost.toLowerCase(), String(account.id)).first()

    const linkUserId = saved.claims.linkUserId ? Number(saved.claims.linkUserId) : null
    let user = null
    if (existingIdentity) {
      if (linkUserId && Number(existingIdentity.user_id) !== linkUserId) {
        return redirectError(c, '该 Mastodon 账号已绑定到其他账号')
      }
      user = await getUserById(db, existingIdentity.user_id)
      if (!user) return redirectError(c, '绑定的本地账号不存在')
    } else if (linkUserId) {
      user = await getUserById(db, linkUserId)
      if (!user) return redirectError(c, '当前登录账号不存在')
    } else {
      const existingUserCount = await countUsers(db)
      if (!isRegistrationEnabled(c.env) && existingUserCount > 0) {
        return redirectError(c, '当前已关闭注册，请使用已有账号登录后在账号面板绑定 Mastodon')
      }
      const isFirstUser = existingUserCount === 0
      const username = await uniqueMastodonUsername(db, account)
      user = await createUser(db, { username, role: isFirstUser ? 'admin' : 'user' })
      if (isFirstUser) await claimLegacyPasskeys(c.env, user.webauthn_user_handle)
    }

    const requestedScope = tokenData.scope || c.env.MASTODON_OAUTH_SCOPE || ''
    const canSync = /(?:^|\s)read:statuses(?:\s|$)/.test(requestedScope) && account.indexable === true
    const encryptedToken = canSync ? await encryptSecret(c.env.SESSION_SECRET, tokenData.access_token) : ''
    const now = Date.now()

    if (existingIdentity) {
      await db.prepare(
        `UPDATE user_identities
         SET user_id = ?, acct = ?, username = ?, avatar = ?, access_token_encrypted = ?, token_scope = ?,
             indexable = ?, last_login_at = ?, updated_at = ?
         WHERE id = ?`,
      ).bind(
        user.id,
        acct,
        account.username || acct,
        account.avatar || '',
        encryptedToken,
        requestedScope,
        account.indexable === true ? 1 : 0,
        now,
        now,
        existingIdentity.id,
      ).run()
    } else {
      await db.prepare(
        `INSERT INTO user_identities
         (user_id, provider, instance, provider_account_id, acct, username, avatar, access_token_encrypted,
          token_scope, indexable, last_login_at, created_at, updated_at)
         VALUES (?, 'mastodon', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        user.id,
        instanceHost.toLowerCase(),
        String(account.id),
        acct,
        account.username || acct,
        account.avatar || '',
        encryptedToken,
        requestedScope,
        account.indexable === true ? 1 : 0,
        now,
        now,
        now,
      ).run()
    }

    if (!canSync) {
      // Login does not need the Mastodon token when status sync is unavailable.
      fetch(`${base}/oauth/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({
          token: tokenData.access_token,
          client_id: c.env.MASTODON_CLIENT_ID,
          client_secret: c.env.MASTODON_CLIENT_SECRET,
        }),
        signal: AbortSignal.timeout(3000),
      }).catch(() => {})
    }
    // Mastodon status import is manual: use the "同步嘟文" button in the account panel.

    const sessionToken = await createSignedToken(c.env.SESSION_SECRET, 'session', SESSION_TTL_MS, sessionClaims(user, 'mastodon', { acct }))
    const headers = new Headers({
      Location: '/?login=mastodon',
      'Cache-Control': 'no-store',
    })
    headers.append('Set-Cookie', formatSetCookie('session', sessionToken, { secure, maxAge: Math.floor(SESSION_TTL_MS / 1000) }))
    headers.append('Set-Cookie', clearOauthCookie)
    return new Response(null, { status: 302, headers })
  })
}
