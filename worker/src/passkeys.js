import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { COSEALG, isoBase64URL } from '@simplewebauthn/server/helpers'
import { resolveProviderFromAaguid, ZERO_AAGUID } from './aaguids.js'
import { sessionClaims } from './auth.js'
import {
  base64UrlDecode,
  createSignedToken,
  formatSetCookie,
  getCookie,
  isHttpsRequest,
} from './utils.js'

const CHALLENGE_TTL_MS = 5 * 60 * 1000
const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const SUPPORTED_ALGS = [COSEALG.ES256, COSEALG.RS256, COSEALG.EdDSA]
const AUTH_CHALLENGE_COOKIE = 'webauthn_auth_challenge'
const REG_CHALLENGE_COOKIE = 'webauthn_reg_challenge'

function getRelyingParty(c) {
  const url = new URL(c.req.url)
  const rpID = c.env.WEBAUTHN_RP_ID || url.hostname
  const inst = c.env.MASTODON_INSTANCE || ''
  const rpName = inst ? `Mastodon Search (${inst})` : 'Mastodon Search'
  return { rpID, rpName, origin: url.origin }
}

async function getUserByHandle(db, handle) {
  return db.prepare('SELECT * FROM users WHERE webauthn_user_handle = ?').bind(handle).first()
}

async function saveChallenge(db, challenge, type, userVerification) {
  const now = Date.now()
  const id = crypto.randomUUID()
  await db.batch([
    db.prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').bind(now),
    db.prepare(
      'INSERT INTO webauthn_challenges (id, challenge, type, user_verification, expires_at) VALUES (?, ?, ?, ?, ?)'
    ).bind(id, challenge, type, userVerification, now + CHALLENGE_TTL_MS),
  ])
  return id
}

async function consumeChallenge(db, id, expectedType) {
  if (!id) return null
  const row = await db.prepare('SELECT * FROM webauthn_challenges WHERE id = ?').bind(id).first()
  if (!row) return null
  const del = await db.prepare('DELETE FROM webauthn_challenges WHERE id = ?').bind(id).run()
  if (!del?.meta?.changes) return null
  if (row.type !== expectedType || row.expires_at < Date.now()) return null
  return row
}

function serializePasskey(row) {
  const provider = resolveProviderFromAaguid(row.aaguid)
  let transports = []
  try {
    const parsed = JSON.parse(row.transports || '[]')
    if (Array.isArray(parsed)) transports = parsed
  } catch {}
  return {
    id: row.id,
    name: row.name,
    aaguid: row.aaguid,
    providerName: provider.name,
    providerKind: provider.kind,
    deviceType: row.device_type,
    backedUp: Boolean(row.backed_up),
    transports,
    registeredAt: row.registered_at,
    lastUsedAt: row.last_used_at || null,
  }
}

export async function hasRegisteredPasskeys(db) {
  try {
    const row = await db.prepare('SELECT 1 AS ok FROM passkeys LIMIT 1').first()
    return Boolean(row)
  } catch {
    return false
  }
}

export function registerPasskeyRoutes(app, { requireAuth, isTurnstileReady }) {
  // Authentication options (requires valid Turnstile session when Turnstile is enabled)
  app.post('/api/auth/passkey/options', async (c) => {
    try {
      if (!(await isTurnstileReady(c))) {
        return c.json({ error: '人机验证已失效，请重新验证', code: 'TURNSTILE_REQUIRED' }, 401)
      }

      const { rpID } = getRelyingParty(c)
      const userVerification = 'preferred'
      const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: [],
        userVerification,
      })

      const challengeId = await saveChallenge(c.env.DB, options.challenge, 'authentication', userVerification)
      const secure = isHttpsRequest(c.req.url)
      return new Response(JSON.stringify(options), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': formatSetCookie(AUTH_CHALLENGE_COOKIE, challengeId, { secure, maxAge: 300 }),
        },
      })
    } catch (err) {
      console.error('passkey auth options error:', err.message)
      return c.json({ error: '无法生成 PassKey 登录选项' }, 500)
    }
  })

  // Authentication verification
  app.post('/api/auth/passkey/verify', async (c) => {
    const secure = isHttpsRequest(c.req.url)
    const clearChallengeCookie = formatSetCookie(AUTH_CHALLENGE_COOKIE, '', { secure, maxAge: 0 })

    try {
      if (!(await isTurnstileReady(c))) {
        return c.json({ error: '人机验证已失效，请重新验证', code: 'TURNSTILE_REQUIRED' }, 401)
      }

      const challengeId = getCookie(c.req.raw, AUTH_CHALLENGE_COOKIE)
      const challengeRow = await consumeChallenge(c.env.DB, challengeId, 'authentication')
      if (!challengeRow) {
        return new Response(JSON.stringify({ error: 'PassKey 登录会话已过期，请重试' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      const body = await c.req.json().catch(() => null)
      const credentialResponse = body?.credential || body
      if (!credentialResponse?.id || !credentialResponse?.response) {
        return new Response(JSON.stringify({ error: '无效的 PassKey 凭证响应' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      const credId = isoBase64URL.trimPadding(String(credentialResponse.id))
      const row = await c.env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(credId).first()
      if (!row) {
        // Explicit 404 allows the client to invoke PublicKeyCredential.signalUnknownCredential
        return new Response(JSON.stringify({ error: '未找到对应的 PassKey 凭证', code: 'CREDENTIAL_NOT_FOUND' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }
      const user = await getUserByHandle(c.env.DB, row.user_id)
      if (!user) {
        return new Response(JSON.stringify({ error: '未找到对应的 PassKey 凭证', code: 'CREDENTIAL_NOT_FOUND' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      let transports = []
      try {
        const parsed = JSON.parse(row.transports || '[]')
        if (Array.isArray(parsed)) transports = parsed
      } catch {}

      const { rpID, origin } = getRelyingParty(c)
      const verification = await verifyAuthenticationResponse({
        response: credentialResponse,
        expectedChallenge: challengeRow.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: row.id,
          publicKey: isoBase64URL.toBuffer(row.public_key),
          counter: Number(row.counter) || 0,
          transports,
        },
        requireUserVerification: challengeRow.user_verification === 'required',
      })

      if (!verification.verified) {
        return new Response(JSON.stringify({ error: 'PassKey 签名验证失败' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      const { newCounter, credentialDeviceType, credentialBackedUp } = verification.authenticationInfo
      await c.env.DB.prepare(
        'UPDATE passkeys SET counter = ?, device_type = ?, backed_up = ?, last_used_at = ? WHERE id = ?'
      ).bind(
        newCounter,
        credentialDeviceType || row.device_type,
        credentialBackedUp ? 1 : 0,
        Date.now(),
        row.id,
      ).run()

      const sessionToken = await createSignedToken(c.env.SESSION_SECRET, 'session', SESSION_TTL_MS, sessionClaims(user, 'passkey'))
      const headers = new Headers()
      headers.set('Content-Type', 'application/json')
      headers.append('Set-Cookie', formatSetCookie('session', sessionToken, { secure, maxAge: 86400 }))
      headers.append('Set-Cookie', clearChallengeCookie)
      return new Response(JSON.stringify({ success: true, role: user.role, username: user.username, method: 'passkey' }), { status: 200, headers })
    } catch (err) {
      console.error('passkey auth verify error:', err.message)
      return new Response(JSON.stringify({ error: 'PassKey 验证失败，请重试或改用密码登录' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
      })
    }
  })

  // List registered PassKeys (authenticated)
  app.get('/api/passkeys', requireAuth, async (c) => {
    try {
      const user = c.get('user')
      const { rpID } = getRelyingParty(c)
      const { results } = await c.env.DB.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY registered_at DESC').bind(user.webauthn_user_handle).all()
      return c.json({
        rpId: rpID,
        userId: user.webauthn_user_handle,
        credentials: results.map(serializePasskey),
      })
    } catch (err) {
      console.error('list passkeys error:', err.message)
      return c.json({ error: '读取 PassKey 列表失败：' + err.message }, 500)
    }
  })

  // Registration options (authenticated)
  app.post('/api/passkeys/register/options', requireAuth, async (c) => {
    try {
      const user = c.get('user')
      const { rpID, rpName } = getRelyingParty(c)
      const userName = user.username
      const userDisplayName = user.username
      const userID = base64UrlDecode(user.webauthn_user_handle)
      const { results } = await c.env.DB.prepare('SELECT id, transports FROM passkeys WHERE user_id = ?').bind(user.webauthn_user_handle).all()
      const excludeCredentials = results
        .filter((row) => row.id && isoBase64URL.isBase64URL(row.id))
        .map((row) => {
          let transports = []
          try {
            const parsed = JSON.parse(row.transports || '[]')
            if (Array.isArray(parsed)) transports = parsed
          } catch {}
          return { id: isoBase64URL.trimPadding(row.id), transports }
        })

      const userVerification = 'preferred'
      const options = await generateRegistrationOptions({
        rpName,
        rpID,
        userName,
        userID,
        userDisplayName,
        attestationType: 'none',
        excludeCredentials,
        authenticatorSelection: {
          residentKey: 'required',
          requireResidentKey: true,
          userVerification,
        },
        supportedAlgorithmIDs: SUPPORTED_ALGS,
      })

      const challengeId = await saveChallenge(c.env.DB, options.challenge, 'registration', userVerification)
      const secure = isHttpsRequest(c.req.url)
      return new Response(JSON.stringify(options), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': formatSetCookie(REG_CHALLENGE_COOKIE, challengeId, { secure, maxAge: 300 }),
        },
      })
    } catch (err) {
      console.error('passkey reg options error:', err.message)
      return c.json({ error: '生成 PassKey 注册选项失败：' + err.message }, 500)
    }
  })

  // Registration verification (authenticated)
  app.post('/api/passkeys/register/verify', requireAuth, async (c) => {
    const secure = isHttpsRequest(c.req.url)
    const clearChallengeCookie = formatSetCookie(REG_CHALLENGE_COOKIE, '', { secure, maxAge: 0 })

    try {
      const challengeId = getCookie(c.req.raw, REG_CHALLENGE_COOKIE)
      const challengeRow = await consumeChallenge(c.env.DB, challengeId, 'registration')
      if (!challengeRow) {
        return new Response(JSON.stringify({ error: '注册会话已过期，请重试' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      const body = await c.req.json().catch(() => null)
      const credentialResponse = body?.credential
      const customName = typeof body?.name === 'string' ? body.name.trim().slice(0, 64) : ''
      if (!credentialResponse?.id || !credentialResponse?.response) {
        return new Response(JSON.stringify({ error: '无效的 PassKey 注册响应' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      const { rpID, origin } = getRelyingParty(c)
      const verification = await verifyRegistrationResponse({
        response: credentialResponse,
        expectedChallenge: challengeRow.challenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: challengeRow.user_verification === 'required',
        supportedAlgorithmIDs: SUPPORTED_ALGS,
      })

      if (!verification.verified || !verification.registrationInfo) {
        return new Response(JSON.stringify({ error: 'PassKey 注册校验未通过' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }

      const {
        aaguid,
        credential,
        credentialType,
        credentialDeviceType,
        credentialBackedUp,
      } = verification.registrationInfo

      const credId = isoBase64URL.trimPadding(credential.id)
      const existing = await c.env.DB.prepare('SELECT id FROM passkeys WHERE id = ?').bind(credId).first()
      if (existing) {
        return new Response(JSON.stringify({ error: '该 PassKey 已经绑定过了' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
        })
      }
      const user = c.get('user')
      const userId = user.webauthn_user_handle
      const publicKeyB64 = isoBase64URL.fromBuffer(credential.publicKey)
      const transports = Array.isArray(credential.transports)
        ? credential.transports
        : (Array.isArray(credentialResponse.response?.transports) ? credentialResponse.response.transports : [])
      const normalizedAaguid = aaguid || ZERO_AAGUID
      const provider = resolveProviderFromAaguid(normalizedAaguid)
      const displayName = customName || provider.name || (credentialDeviceType === 'multiDevice' ? '同步通行密钥' : '设备通行密钥')
      const now = Date.now()

      await c.env.DB.prepare(
        `INSERT INTO passkeys (id, user_id, public_key, credential_type, device_type, backed_up, aaguid, name, transports, counter, registered_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`
      ).bind(
        credId,
        userId,
        publicKeyB64,
        credentialType || 'public-key',
        credentialDeviceType || 'singleDevice',
        credentialBackedUp ? 1 : 0,
        normalizedAaguid,
        displayName,
        JSON.stringify(transports),
        Number(credential.counter) || 0,
        now,
      ).run()

      const saved = await c.env.DB.prepare('SELECT * FROM passkeys WHERE id = ?').bind(credId).first()
      return new Response(JSON.stringify({ success: true, credential: serializePasskey(saved) }), {
        status: 201,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
      })
    } catch (err) {
      console.error('passkey reg verify error:', err.message)
      return new Response(JSON.stringify({ error: '保存 PassKey 失败，请重试' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'Set-Cookie': clearChallengeCookie },
      })
    }
  })

  // Rename PassKey (authenticated)
  app.put('/api/passkeys/:id', requireAuth, async (c) => {
    try {
      const id = isoBase64URL.trimPadding(c.req.param('id'))
      const body = await c.req.json().catch(() => null)
      const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 64) : ''
      if (!name) return c.json({ error: '名称不能为空' }, 400)

      const user = c.get('user')
      const res = await c.env.DB.prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').bind(name, id, user.webauthn_user_handle).run()
      if (!res?.meta?.changes) return c.json({ error: '未找到该 PassKey' }, 404)
      return c.json({ success: true, id, name })
    } catch (err) {
      console.error('rename passkey error:', err.message)
      return c.json({ error: '更新名称失败' }, 500)
    }
  })

  // Delete PassKey (authenticated)
  app.delete('/api/passkeys/:id', requireAuth, async (c) => {
    try {
      const id = isoBase64URL.trimPadding(c.req.param('id'))
      const user = c.get('user')
      const res = await c.env.DB.prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').bind(id, user.webauthn_user_handle).run()
      if (!res?.meta?.changes) return c.json({ error: '未找到该 PassKey' }, 404)
      return c.json({ success: true })
    } catch (err) {
      console.error('delete passkey error:', err.message)
      return c.json({ error: '删除 PassKey 失败' }, 500)
    }
  })
}
