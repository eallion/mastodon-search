import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import app from '../src/index.js'
import { syncMastodonHistoricalRange, syncMastodonIdentity } from '../src/mastodon-sync.js'
import { encryptSecret } from '../src/utils.js'
import { generateTotpCode } from '../src/two-factor.js'
import { tokenizeForSearch } from '../src/search-tokens.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const migrationsDir = path.resolve(__dirname, '../migrations')

function createD1Database({ includePasskeyMigration = true } = {}) {
  const sqlite = new DatabaseSync(':memory:')
  const files = includePasskeyMigration
    ? ['001_init.sql', '002_add_reply.sql', '003_passkeys.sql', '004_search_and_reconcile.sql', '005_accounts.sql', '006_two_factor.sql', '007_sync_options.sql', '008_search_tokens.sql', '009_identity_avatar.sql', '010_sync_quota.sql']
    : ['001_init.sql', '002_add_reply.sql', '004_search_and_reconcile.sql', '005_accounts.sql', '006_two_factor.sql', '007_sync_options.sql', '008_search_tokens.sql', '009_identity_avatar.sql', '010_sync_quota.sql']
  for (const file of files) {
    sqlite.exec(readFileSync(path.join(migrationsDir, file), 'utf8'))
  }

  class PreparedStatement {
    constructor(sql, params = []) {
      this.sql = sql
      this.params = params
    }
    bind(...params) {
      return new PreparedStatement(this.sql, params)
    }
    async all() {
      const stmt = sqlite.prepare(this.sql)
      const results = stmt.all(...this.params)
      return { results, success: true }
    }
    async first() {
      const stmt = sqlite.prepare(this.sql)
      return stmt.get(...this.params) ?? null
    }
    async run() {
      const stmt = sqlite.prepare(this.sql)
      const info = stmt.run(...this.params)
      return { success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid || 0), rows_written: Number(info.changes) } }
    }
  }

  return {
    sqlite,
    prepare(sql) {
      return new PreparedStatement(sql)
    },
    async batch(statements) {
      const out = []
      for (const s of statements) {
        if (/^\s*select/i.test(s.sql)) {
          out.push(await s.all())
        } else {
          out.push(await s.run())
        }
      }
      return out
    },
  }
}

function toBase64Url(bytes) {
  return Buffer.from(bytes).toString('base64url')
}

function createCookieJar() {
  const cookies = new Map()
  return {
    applyFromResponse(res) {
      const setCookies = typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : []
      for (const raw of setCookies) {
        const [pair, ...attrs] = raw.split(';').map((s) => s.trim())
        const eqIdx = pair.indexOf('=')
        if (eqIdx === -1) continue
        const name = pair.slice(0, eqIdx)
        const val = pair.slice(eqIdx + 1)
        const hasMaxAgeZero = attrs.some((a) => /^max-age=0$/i.test(a))
        if (hasMaxAgeZero || val === '') {
          cookies.delete(name)
        } else {
          cookies.set(name, { value: val, raw })
        }
      }
      return setCookies
    },
    header() {
      return Array.from(cookies.entries())
        .map(([k, v]) => `${k}=${v.value}`)
        .join('; ')
    },
    get(name) {
      return cookies.get(name)
    },
  }
}

// Minimal CBOR helpers for generating a real WebAuthn ES256 credential in tests
function cborUint(major, n) {
  if (n < 24) return Uint8Array.from([(major << 5) | n])
  if (n < 256) return Uint8Array.from([(major << 5) | 24, n])
  return Uint8Array.from([(major << 5) | 25, (n >> 8) & 0xff, n & 0xff])
}
function cborInt(n) {
  if (n >= 0) return cborUint(0, n)
  return cborUint(1, -1 - n)
}
function cborBytes(bytes) {
  return Buffer.concat([cborUint(2, bytes.length), Buffer.from(bytes)])
}
function cborText(str) {
  const b = Buffer.from(str, 'utf8')
  return Buffer.concat([cborUint(3, b.length), b])
}
function cborMap(entries) {
  const chunks = [cborUint(5, entries.length)]
  for (const [k, v] of entries) {
    chunks.push(k, v)
  }
  return Buffer.concat(chunks)
}

function encodeCoseEs256PublicKey(xBytes, yBytes) {
  return cborMap([
    [cborInt(1), cborInt(2)],   // kty: EC2
    [cborInt(3), cborInt(-7)],  // alg: ES256
    [cborInt(-1), cborInt(1)],  // crv: P-256
    [cborInt(-2), cborBytes(xBytes)],
    [cborInt(-3), cborBytes(yBytes)],
  ])
}

async function createMockAuthenticator(rpId = 'search.example.test', origin = 'https://search.example.test') {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey)
  const xBytes = Buffer.from(jwk.x, 'base64url')
  const yBytes = Buffer.from(jwk.y, 'base64url')
  const coseKey = encodeCoseEs256PublicKey(xBytes, yBytes)
  const credId = crypto.getRandomValues(new Uint8Array(32))
  // Bitwarden AAGUID: d548826e-79b4-db40-a3d8-11116f7e8349
  const bitwardenAaguid = Buffer.from('d548826e79b4db40a3d811116f7e8349', 'hex')
  const rpIdHash = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(rpId)))

  return {
    credIdB64Url: toBase64Url(credId),
    async createRegistration(challenge) {
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin: false,
      }))
      // flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) | AT (0x40) = 0x5d
      const flags = Buffer.from([0x5d])
      const signCount = Buffer.alloc(4)
      const credIdLen = Buffer.alloc(2)
      credIdLen.writeUInt16BE(credId.length, 0)
      const authData = Buffer.concat([
        rpIdHash,
        flags,
        signCount,
        bitwardenAaguid,
        credIdLen,
        credId,
        coseKey,
      ])
      const attestationObject = cborMap([
        [cborText('fmt'), cborText('none')],
        [cborText('attStmt'), cborMap([])],
        [cborText('authData'), cborBytes(authData)],
      ])
      return {
        id: toBase64Url(credId),
        rawId: toBase64Url(credId),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: toBase64Url(clientDataJSON),
          attestationObject: toBase64Url(attestationObject),
          transports: ['internal', 'hybrid'],
        },
      }
    },
    async createAssertion(challenge, counter = 0) {
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin: false,
      }))
      const clientDataHash = Buffer.from(await crypto.subtle.digest('SHA-256', clientDataJSON))
      // flags: UP (0x01) | UV (0x04) | BE (0x08) | BS (0x10) = 0x1d
      const flags = Buffer.from([0x1d])
      const signCount = Buffer.alloc(4)
      signCount.writeUInt32BE(counter, 0)
      const authData = Buffer.concat([rpIdHash, flags, signCount])
      const sigBase = Buffer.concat([authData, clientDataHash])
      // WebCrypto ECDSA returns IEEE P1363 (r || s); convert to ASN.1 DER for WebAuthn assertion
      const p1363 = new Uint8Array(
        await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, sigBase)
      )
      const derSig = p1363ToDer(p1363)
      return {
        id: toBase64Url(credId),
        rawId: toBase64Url(credId),
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: {},
        response: {
          clientDataJSON: toBase64Url(clientDataJSON),
          authenticatorData: toBase64Url(authData),
          signature: toBase64Url(derSig),
        },
      }
    },
  }
}

function p1363ToDer(sig) {
  const r = trimAndPadInt(sig.slice(0, 32))
  const s = trimAndPadInt(sig.slice(32, 64))
  return Buffer.concat([
    Buffer.from([0x30, 2 + r.length + 2 + s.length]),
    Buffer.from([0x02, r.length]),
    r,
    Buffer.from([0x02, s.length]),
    s,
  ])
}

function trimAndPadInt(buf) {
  let i = 0
  while (i < buf.length - 1 && buf[i] === 0) i++
  let sliced = Buffer.from(buf.slice(i))
  if (sliced[0] & 0x80) sliced = Buffer.concat([Buffer.from([0x00]), sliced])
  return sliced
}

function createEnv(db) {
  return {
    DB: db,
    TURNSTILE_SITE_KEY: 'test-turnstile-site-key',
    TURNSTILE_SECRET_KEY: 'test-turnstile-secret-value',
    SESSION_SECRET: 'test-session-secret-value-at-least-32-chars',
    MASTODON_INSTANCE: 'mastodon.example',
    MASTODON_ACCOUNT: 'testuser',
    WEBHOOK_SECRET: 'webhook-secret',
    BACKFILL_KEY: 'test-backfill-key',
    MASTODON_CLIENT_ID: 'test-client-id',
    MASTODON_CLIENT_SECRET: 'test-client-secret',
    MASTODON_REDIRECT_URI: 'https://search.example.test/api/auth/mastodon/callback',
    ACCESS_TEAM_DOMAIN: '',
    ACCESS_AUD: '',
  }
}

async function seedStatuses(db) {
  const rows = [
    ['101', 'First archived status about Linux and Ubuntu 26.04', '2026-11-20T10:00:00.000Z', '', 'linux,ubuntu', 'public', 'en', 0],
    ['102', 'Second status mentioning 100% passkey safety &amp; snacks', '2026-11-22T10:00:00.000Z', '', 'passkey', 'public', 'en', 0],
    ['103', 'Reply status discussing Rust & Cloudflare Workers', '2026-11-25T10:00:00.000Z', '99', 'rust,cloudflare', 'public', 'en', 0],
    ['104', 'Newest status 今天去公园散步 <script>alert(1)</script> plain text safety', '2026-11-27T10:00:00.000Z', '', 'security', 'public', 'zh', 1],
  ]
  for (const [id, content, rawDate, replyId, tags, visibility, language, sensitive] of rows) {
    await db.prepare(
      `INSERT INTO statuses (mastodon_id, content, content_tokens, tag_tokens, raw_date, in_reply_to_id, account_username, account_display_name, account_avatar, tags, visibility, language, sensitive)
       VALUES (?, ?, ?, ?, ?, ?, 'testuser', 'testuser', '', ?, ?, ?, ?)`
    ).bind(id, content, tokenizeForSearch(content), tokenizeForSearch(tags), rawDate, replyId, tags, visibility, language, sensitive).run()
  }
}

function createClient(app, env, base = 'https://search.example.test') {
  const jar = createCookieJar()
  const req = async (pathName, options = {}) => {
    const headers = new Headers(options.headers || {})
    const cookieHeader = jar.header()
    if (cookieHeader) headers.set('Cookie', cookieHeader)
    const res = await app.fetch(new Request(base + pathName, { ...options, headers }), env)
    jar.applyFromResponse(res)
    return res
  }
  return { jar, req }
}

async function signWebhook(body, secret) {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(body))
  return 'sha256=' + Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

test('Static frontend assets are external, safe, and include all login entry points', () => {
  const html = readFileSync(path.resolve(__dirname, '../public/index.html'), 'utf8')
  const js = readFileSync(path.resolve(__dirname, '../public/app.js'), 'utf8')
  const css = readFileSync(path.resolve(__dirname, '../public/styles.css'), 'utf8')
  const headers = readFileSync(path.resolve(__dirname, '../public/_headers'), 'utf8')
  assert.ok(html.includes('<script src="/app.js" defer></script>'))
  assert.ok(html.includes('rel="icon" href="/favicon.svg"'))
  assert.ok(readFileSync(path.resolve(__dirname, '../public/favicon.svg'), 'utf8').includes('<svg'))
  assert.ok(html.includes('id="registerForm"'))
  assert.ok(html.includes('id="usernameInput"'))
  assert.ok(html.includes('id="twoFactorForm"'))
  assert.ok(html.includes('id="usernameForm"'))
  assert.ok(html.includes('id="twoFactorEnableForm"'))
  assert.ok(html.includes('id="twoFactorQr"'))
  assert.ok(html.includes('/vendor/qrcode.js'))
  assert.ok(readFileSync(path.resolve(__dirname, '../public/vendor/qrcode.js'), 'utf8').includes('createDataURL'))
  assert.ok(html.includes('<link rel="stylesheet" href="/styles.css">'))
  assert.ok(html.includes('id="mastodonLoginBtn"'))
  assert.ok(html.includes('id="loginBtn"'))
  assert.ok(html.includes('id="backFromAuthBtn"'))
  assert.ok(!html.includes('onclick='))
  assert.ok(!js.includes('innerHTML'))
  assert.ok(!js.includes('onclick='))
  assert.ok(css.includes('.status-item'))
  assert.ok(headers.includes("Content-Security-Policy:"))
  assert.ok(headers.includes('https://challenges.cloudflare.com'))
})

test('Public search works without login; FTS5, filters, cursor pagination and limits work', async () => {
  const db = createD1Database()
  await seedStatuses(db)
  const env = createEnv(db)
  const { req } = createClient(app, env)

  const latest = await req('/api/search?limit=2')
  assert.equal(latest.status, 200)
  assert.ok(latest.headers.get('Cache-Control').includes('no-store'))
  const p1 = await latest.json()
  assert.equal(p1.total, 4)
  assert.equal(p1.hasMore, true)
  assert.deepEqual(p1.items.map((i) => i.id), ['104', '103'])
  assert.ok(p1.nextCursor)
  assert.equal(p1.items[0].sensitive, true)
  assert.equal(p1.items[0].language, 'zh')
  assert.ok(p1.items[0].account.avatar.includes('/503b51253dd479ce.png'))

  const p2Res = await req('/api/search?limit=2&cursor=' + encodeURIComponent(p1.nextCursor))
  assert.equal(p2Res.status, 200)
  const p2 = await p2Res.json()
  assert.equal(p2.hasMore, false)
  assert.equal(p2.total, null)
  assert.deepEqual(p2.items.map((i) => i.id), ['102', '101'])

  const english = await (await req('/api/search?q=Ubuntu')).json()
  assert.deepEqual(english.items.map((i) => i.id), ['101'])

  const chinese = await (await req('/api/search?q=' + encodeURIComponent('公园散步'))).json()
  assert.deepEqual(chinese.items.map((i) => i.id), ['104'])

  const short = await (await req('/api/search?q=Li')).json()
  assert.ok(short.items.some((i) => i.id === '101'))

  const shortChinese = await (await req('/api/search?q=' + encodeURIComponent('公园'))).json()
  assert.deepEqual(shortChinese.items.map((i) => i.id), ['104'])

  const singleChinese = await (await req('/api/search?q=' + encodeURIComponent('园'))).json()
  assert.deepEqual(singleChinese.items.map((i) => i.id), ['104'])

  const multiShortChinese = await (await req('/api/search?q=' + encodeURIComponent('公园 散步'))).json()
  assert.deepEqual(multiShortChinese.items.map((i) => i.id), ['104'])

  const tag = await (await req('/api/search?q=' + encodeURIComponent('#rust'))).json()
  assert.deepEqual(tag.items.map((i) => i.id), ['103'])

  const reply = await (await req('/api/search?q=' + encodeURIComponent('is:reply'))).json()
  assert.deepEqual(reply.items.map((i) => i.id), ['103'])

  const negated = await (await req('/api/search?q=' + encodeURIComponent('-passkey'))).json()
  assert.ok(!negated.items.some((i) => i.id === '102'))
  assert.equal(negated.items.length, 3)

  const before = await (await req('/api/search?q=' + encodeURIComponent('before:2026-11-25'))).json()
  assert.deepEqual(before.items.map((i) => i.id), ['102', '101'])

  const after = await (await req('/api/search?q=' + encodeURIComponent('after:2026-11-25'))).json()
  assert.deepEqual(after.items.map((i) => i.id), ['104', '103'])

  const media = await (await req('/api/search?q=' + encodeURIComponent('is:sensitive'))).json()
  assert.deepEqual(media.items.map((i) => i.id), ['104'])

  const tooLong = await req('/api/search?q=' + 'a'.repeat(201))
  assert.equal(tooLong.status, 400)
  const badCursor = await req('/api/search?cursor=not-a-cursor')
  assert.equal(badCursor.status, 400)
})

test('PUBLIC_SEARCH=false requires login for search while login endpoints stay usable', async () => {
  const db = createD1Database()
  await seedStatuses(db)
  const env = {
    ...createEnv(db),
    PUBLIC_SEARCH: 'false',
    TURNSTILE_SITE_KEY: '',
    TURNSTILE_SECRET_KEY: '',
  }
  const { jar, req } = createClient(app, env)

  const config = await (await req('/api/config')).json()
  assert.equal(config.publicSearch, false)
  const auth = await req('/api/auth')
  assert.equal(auth.status, 200)
  assert.equal((await auth.json()).publicSearch, false)

  const anonymous = await req('/api/search')
  assert.equal(anonymous.status, 401)
  assert.equal((await anonymous.json()).code, 'LOGIN_REQUIRED')

  const register = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'privateuser', password: 'private-pass-123' }),
  })
  assert.equal(register.status, 200)
  assert.equal((await register.json()).role, 'admin')
  assert.ok(jar.get('session'))

  const loggedIn = await req('/api/search')
  assert.equal(loggedIn.status, 200)
  assert.equal((await loggedIn.json()).items.length, 4)

  const logout = await req('/api/auth', { method: 'DELETE' })
  assert.equal(logout.status, 200)
  const afterLogout = await req('/api/search')
  assert.equal(afterLogout.status, 401)
  assert.equal((await afterLogout.json()).code, 'LOGIN_REQUIRED')
})

test('Avatar column takes priority over the default avatar', async () => {
  const db = createD1Database()
  await db.prepare(
    `INSERT INTO statuses (mastodon_id, content, raw_date, account_username, account_display_name, account_avatar, tags)
     VALUES ('201', 'Avatar test content', '2026-12-01T00:00:00.000Z', 'testuser', 'testuser', 'https://cdn.example/avatar.png', 'test')`
  ).run()
  const env = createEnv(db)
  const { req } = createClient(app, env)
  const data = await (await req('/api/search')).json()
  assert.equal(data.items[0].account.avatar, 'https://cdn.example/avatar.png')
})

test('Account registration, username+password login, Turnstile, and per-account PassKey flow work', async () => {
  const db = createD1Database()
  await seedStatuses(db)
  const env = createEnv(db)
  const { jar, req } = createClient(app, env)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('challenges.cloudflare.com/turnstile/v0/siteverify')) {
      const parsed = JSON.parse(init.body)
      return new Response(JSON.stringify({ success: parsed.response === 'valid-turnstile-token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return originalFetch(url, init)
  }

  try {
    const authInit = await req('/api/auth')
    assert.equal(authInit.status, 200)
    const initData = await authInit.json()
    assert.equal(initData.authenticated, false)
    assert.equal(initData.publicSearch, true)

    const registerBeforeTurnstile = await req('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
    })
    assert.equal(registerBeforeTurnstile.status, 401)
    assert.equal((await registerBeforeTurnstile.json()).code, 'TURNSTILE_REQUIRED')

    const loginBeforeTurnstile = await req('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
    })
    assert.equal(loginBeforeTurnstile.status, 401)
    assert.equal((await loginBeforeTurnstile.json()).code, 'TURNSTILE_REQUIRED')

    const tsBad = await req('/api/auth/turnstile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnstile_token: 'bad' }),
    })
    assert.equal(tsBad.status, 401)

    const tsGood = await req('/api/auth/turnstile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnstile_token: 'valid-turnstile-token' }),
    })
    assert.equal(tsGood.status, 200)
    assert.ok(jar.get('turnstile_pass'))
    assert.ok(!/max-age=/i.test(jar.get('turnstile_pass').raw))

    const badUsername = await req('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'x', password: 'alice-password-123' }),
    })
    assert.equal(badUsername.status, 400)

    const register = await req('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'alice-password-123' }),
    })
    assert.equal(register.status, 200)
    const regData = await register.json()
    assert.equal(regData.role, 'admin')
    assert.equal(regData.username, 'alice')
    assert.ok(jar.get('session'))

    const status = await (await req('/api/auth')).json()
    assert.equal(status.authenticated, true)
    assert.equal(status.role, 'admin')
    assert.equal(status.username, 'alice')
    assert.equal(status.method, 'password')
    assert.equal(status.hasPassword, true)

    const dbUser = await db.prepare('SELECT * FROM users WHERE username_lower = ?').bind('alice').first()
    assert.ok(dbUser.webauthn_user_handle)

    // Second registered account is a regular user
    const dupRegister = await req('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'another-pass-123' }),
    })
    assert.equal(dupRegister.status, 409)

    const logoutRes = await req('/api/auth', { method: 'DELETE' })
    assert.equal(logoutRes.status, 200)
    assert.equal((await logoutRes.json()).turnstileVerified, true)
    assert.equal(jar.get('session'), undefined)
    assert.ok(jar.get('turnstile_pass'))
    assert.equal((await (await req('/api/auth')).json()).authenticated, false)

    const wrongPw = await req('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'wrong' }),
    })
    assert.equal(wrongPw.status, 401)

    const login = await req('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'ALICE', password: 'alice-password-123' }),
    })
    assert.equal(login.status, 200)
    assert.ok(jar.get('session'))
    assert.equal((await (await req('/api/auth')).json()).username, 'alice')

    // PassKey bound to the current account
    const auth = await createMockAuthenticator('search.example.test', 'https://search.example.test')
    const regOptRes = await req('/api/passkeys/register/options', { method: 'POST' })
    assert.equal(regOptRes.status, 200)
    const regOpts = await regOptRes.json()
    assert.equal(regOpts.user.id, dbUser.webauthn_user_handle)
    const attestation = await auth.createRegistration(regOpts.challenge)
    const regVerifyRes = await req('/api/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: attestation, name: '' }),
    })
    assert.equal(regVerifyRes.status, 201)
    assert.equal((await regVerifyRes.json()).credential.providerName, 'Bitwarden')

    const regReplay = await req('/api/passkeys/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: attestation }),
    })
    assert.equal(regReplay.status, 400)

    const listData = await (await req('/api/passkeys')).json()
    assert.equal(listData.credentials.length, 1)
    assert.equal(listData.userId, dbUser.webauthn_user_handle)

    const renameRes = await req('/api/passkeys/' + encodeURIComponent(auth.credIdB64Url), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Ubuntu Bitwarden' }),
    })
    assert.equal(renameRes.status, 200)

    const logout2 = await req('/api/auth', { method: 'DELETE' })
    assert.equal(logout2.status, 200)

    // PassKey login resolves to the owning account
    const authOptRes = await req('/api/auth/passkey/options', { method: 'POST' })
    assert.equal(authOptRes.status, 200)
    const authOpts = await authOptRes.json()
    assert.deepEqual(authOpts.allowCredentials, [])
    const unknownOpts = await (await req('/api/auth/passkey/options', { method: 'POST' })).json()
    const unknownAssertion = await auth.createAssertion(unknownOpts.challenge, 1)
    unknownAssertion.id = 'dW5rbm93bi1jcmVkLWlk'
    unknownAssertion.rawId = 'dW5rbm93bi1jcmVkLWlk'
    const unknownVerify = await req('/api/auth/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: unknownAssertion }),
    })
    assert.equal(unknownVerify.status, 404)

    const authOpt2 = await (await req('/api/auth/passkey/options', { method: 'POST' })).json()
    const assertion = await auth.createAssertion(authOpt2.challenge, 1)
    const verifyAuthRes = await req('/api/auth/passkey/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: assertion }),
    })
    assert.equal(verifyAuthRes.status, 200)
    assert.ok(jar.get('session'))
    const passkeyStatus = await (await req('/api/auth')).json()
    assert.equal(passkeyStatus.role, 'admin')
    assert.equal(passkeyStatus.username, 'alice')
    assert.equal(passkeyStatus.method, 'passkey')

    // Password change
    const changePw = await req('/api/auth/password', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_password: 'alice-password-123', new_password: 'new-alice-pass-456' }),
    })
    assert.equal(changePw.status, 200)

    const delRes = await req('/api/passkeys/' + encodeURIComponent(auth.credIdB64Url), { method: 'DELETE' })
    assert.equal(delRes.status, 200)
    assert.equal((await (await req('/api/auth')).json()).hasPasskeys, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Webhook verifies HMAC, filters account/visibility/reblog, upserts and deletes on updates', async () => {
  const db = createD1Database()
  await seedStatuses(db)
  const env = createEnv(db)
  const { req } = createClient(app, env)

  const postWebhook = async (payload, { secret = env.WEBHOOK_SECRET, signature, rawBody } = {}) => {
    const body = rawBody !== undefined ? rawBody : JSON.stringify(payload)
    const sig = signature !== undefined ? signature : await signWebhook(body, secret)
    return req('/api/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature': sig },
      body,
    })
  }
  const count = async () => (await db.prepare('SELECT COUNT(*) AS c FROM statuses').first()).c

  assert.equal((await postWebhook({ event: 'status.created', object: {} }, { secret: 'wrong' })).status, 401)
  assert.equal((await postWebhook(null, { rawBody: 'not-json' })).status, 400)

  const missingSecretEnv = { ...env, WEBHOOK_SECRET: '' }
  const missingSecretRes = await app.fetch(new Request('https://search.example.test/api/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hub-Signature': 'sha256=aa' },
    body: '{}',
  }), missingSecretEnv)
  assert.equal(missingSecretRes.status, 503)

  const baseStatus = {
    id: '501',
    created_at: '2026-12-01T10:00:00.000Z',
    content: '<p>Hello <strong>世界和平</strong></p>',
    visibility: 'public',
    url: 'https://mastodon.example/@testuser/501',
    tags: [{ name: 'test' }],
    account: { id: '1', username: 'testuser', acct: 'testuser', display_name: 'Test User', url: 'https://mastodon.example/@testuser', avatar: 'https://cdn.example/a.png', domain: null, indexable: true },
  }

  // other account ignored
  assert.equal((await postWebhook({
    event: 'status.created',
    object: { ...baseStatus, id: '502', account: { ...baseStatus.account, username: 'other', acct: 'other' } },
  })).status, 200)
  assert.equal(await count(), 4)

  // non-indexable account ignored (Mastodon full-text search opt-out)
  assert.equal((await postWebhook({
    event: 'status.created',
    object: { ...baseStatus, id: '504', account: { ...baseStatus.account, username: 'optedout', acct: 'optedout', indexable: false } },
  })).status, 200)
  assert.equal(await count(), 4)

  // reblog ignored
  await postWebhook({ event: 'status.created', object: { ...baseStatus, id: '503', reblog: { id: '1' } } })
  assert.equal(await count(), 4)

  // public created
  assert.equal((await postWebhook({ event: 'status.created', object: baseStatus })).status, 200)
  assert.equal(await count(), 5)
  const found = await (await req('/api/search?q=' + encodeURIComponent('世界和平'))).json()
  assert.equal(found.items.length, 1)
  assert.equal(found.items[0].content, 'Hello 世界和平')
  assert.equal(found.items[0].account.avatar, 'https://cdn.example/a.png')

  // updated content upserts in place
  await postWebhook({ event: 'status.updated', object: { ...baseStatus, content: '<p>Updated Hello 世界和平</p>' } })
  assert.equal(await count(), 5)
  const updated = await (await req('/api/search?q=' + encodeURIComponent('Updated'))).json()
  assert.equal(updated.items[0].id, '501')

  // updated to private removes existing row
  await postWebhook({ event: 'status.updated', object: { ...baseStatus, visibility: 'private' } })
  assert.equal(await count(), 4)

  // re-add then delete via defensive status.deleted handler
  await postWebhook({ event: 'status.created', object: baseStatus })
  assert.equal(await count(), 5)
  await postWebhook({ event: 'status.deleted', object: { id: '501' } })
  assert.equal(await count(), 4)
})

test('Webhook respects SYNC_REBLOGS and SYNC_REPLIES defaults', async () => {
  const db = createD1Database()
  const env = createEnv(db)
  const baseAccount = { id: '1', username: 'testuser', acct: 'testuser', display_name: 'Test User', url: 'https://mastodon.example/@testuser', avatar: 'https://cdn.example/a.png', domain: null, indexable: true }
  const reblogPayload = {
    event: 'status.created',
    object: {
      id: '801',
      created_at: '2026-12-12T10:00:00.000Z',
      content: '',
      visibility: 'public',
      url: 'https://mastodon.example/@testuser/801',
      tags: [],
      account: baseAccount,
      reblog: {
        id: 'orig-1',
        created_at: '2026-12-11T10:00:00.000Z',
        content: '<p>Boosted original</p>',
        visibility: 'public',
        url: 'https://mastodon.example/@other/orig-1',
        tags: [{ name: 'boosttag' }],
        account: { id: '9', username: 'other', acct: 'other', domain: 'remote.example' },
        media_attachments: [],
        poll: null,
        card: null,
      },
    },
  }
  const post = async (targetEnv, payload, id) => {
    const body = JSON.stringify(payload)
    const sig = await signWebhook(body, targetEnv.WEBHOOK_SECRET)
    return app.fetch(new Request('https://search.example.test/api/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hub-Signature': sig },
      body,
    }), targetEnv)
  }
  // default SYNC_REBLOGS=false ignores boost
  assert.equal((await post(env, reblogPayload)).status, 200)
  assert.equal((await db.prepare('SELECT COUNT(*) AS c FROM statuses').first()).c, 0)

  const reblogEnv = { ...env, SYNC_REBLOGS: 'true' }
  assert.equal((await post(reblogEnv, reblogPayload)).status, 200)
  const boosted = await db.prepare("SELECT * FROM statuses WHERE mastodon_id = '801'").first()
  assert.ok(boosted)
  assert.equal(boosted.content, 'Boosted original')
  assert.equal(boosted.tags, 'boosttag')
  assert.equal(boosted.account_username, 'testuser')

  const replyPayload = {
    event: 'status.created',
    object: {
      id: '802',
      created_at: '2026-12-12T11:00:00.000Z',
      content: '<p>Reply content</p>',
      visibility: 'public',
      in_reply_to_id: '99',
      url: 'https://mastodon.example/@testuser/802',
      tags: [],
      account: baseAccount,
    },
  }
  const noReplyEnv = { ...env, SYNC_REPLIES: 'false' }
  assert.equal((await post(noReplyEnv, replyPayload)).status, 200)
  assert.equal(await db.prepare("SELECT 1 AS x FROM statuses WHERE mastodon_id = '802'").first(), null)
  assert.equal((await post(env, replyPayload)).status, 200)
  assert.ok(await db.prepare("SELECT 1 AS x FROM statuses WHERE mastodon_id = '802'").first())
})

test('Per-identity sync options override Cloudflare defaults', async () => {
  const db = createD1Database()
  const env = {
    ...createEnv(db),
    TURNSTILE_SITE_KEY: '',
    TURNSTILE_SECRET_KEY: '',
    SYNC_REBLOGS: 'false',
    SYNC_REPLIES: 'true',
  }
  const { jar, req } = createClient(app, env)
  const register = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'optuser', password: 'opts-zfzzmx-652' }),
  })
  assert.equal(register.status, 200)
  const userId = (await db.prepare("SELECT id FROM users WHERE username_lower = 'optuser'").first()).id
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'options-token')
  const now = Date.now()
  await db.prepare(
    `INSERT INTO user_identities
      (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '321', 'optuser', 'optuser', ?, 'profile read:statuses', 1, ?, ?)`,
  ).bind(userId, encrypted, now, now).run()
  const identity = await db.prepare('SELECT id FROM user_identities').first()

  const initial = await (await req('/api/auth/identities')).json()
  assert.equal(initial.defaults.syncReblogs, false)
  assert.equal(initial.defaults.syncReplies, true)
  assert.equal(initial.identities[0].syncReblogs, false)
  assert.equal(initial.identities[0].syncReplies, true)
  assert.equal(initial.identities[0].syncOptionsOverridden, false)

  const update = await req('/api/auth/identities/' + identity.id + '/sync-options', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sync_reblogs: true, sync_replies: false }),
  })
  assert.equal(update.status, 200)
  const updated = await (await req('/api/auth/identities')).json()
  assert.equal(updated.identities[0].syncReblogs, true)
  assert.equal(updated.identities[0].syncReplies, false)
  assert.equal(updated.identities[0].syncOptionsOverridden, true)
  const saved = await db.prepare('SELECT sync_reblogs, sync_replies FROM user_identities WHERE id = ?').bind(identity.id).first()
  assert.equal(saved.sync_reblogs, 1)
  assert.equal(saved.sync_replies, 0)
  assert.ok(jar.get('session'))
})

test('Sync endpoints require BACKFILL_KEY (and Access when configured) and reconcile prunes old rows', async () => {
  const db = createD1Database()
  await seedStatuses(db)
  const env = createEnv(db)
  const { req } = createClient(app, env)

  const noKeyEnv = { ...env, BACKFILL_KEY: '' }
  const noKeyRes = await app.fetch(new Request('https://search.example.test/api/sync/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }), noKeyEnv)
  assert.equal(noKeyRes.status, 404)

  const badAuth = await req('/api/sync/start', {
    method: 'POST',
    headers: { 'Authorization': 'Bearer wrong', 'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(badAuth.status, 401)

  const authHeaders = { Authorization: `Bearer ${env.BACKFILL_KEY}`, 'Content-Type': 'application/json' }
  const startRes = await req('/api/sync/start', { method: 'POST', headers: authHeaders, body: '{}' })
  assert.equal(startRes.status, 200)
  const { run_id: runId, started_at: startedAt } = await startRes.json()

  const batchRes = await req('/api/sync/batch', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      run_id: runId,
      statuses: [{
        mastodon_id: '601',
        content: 'Synced status from VPS',
        raw_date: '2026-12-10T00:00:00.000Z',
        account_username: 'testuser',
        account_display_name: 'Test User',
        account_url: 'https://mastodon.example/@testuser',
        tags: 'sync',
        status_url: 'https://mastodon.example/@testuser/601',
        language: 'en',
        sensitive: false,
      }],
    }),
  })
  assert.equal(batchRes.status, 200)
  assert.equal((await batchRes.json()).inserted, 1)

  const commitRes = await req('/api/sync/commit', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ run_id: runId, started_at: startedAt }),
  })
  assert.equal(commitRes.status, 200)
  const commitData = await commitRes.json()
  assert.equal(commitData.deleted, 4)

  const remaining = await (await db.prepare('SELECT mastodon_id FROM statuses').all()).results
  assert.deepEqual(remaining.map((r) => r.mastodon_id), ['601'])

  const tooMany = await req('/api/sync/batch', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ statuses: Array.from({ length: 201 }, (_, i) => ({ mastodon_id: String(700 + i), raw_date: '2026-12-01T00:00:00.000Z' })) }),
  })
  assert.equal(tooMany.status, 400)

  const accessEnv = { ...env, ACCESS_TEAM_DOMAIN: 'https://team.cloudflareaccess.com', ACCESS_AUD: 'aud-tag' }
  const accessRes = await app.fetch(new Request('https://search.example.test/api/sync/start', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.BACKFILL_KEY}`, 'Content-Type': 'application/json' },
    body: '{}',
  }), accessEnv)
  assert.equal(accessRes.status, 403)
  const accessPasskeyRes = await app.fetch(new Request('https://search.example.test/api/passkeys', { headers: { Cookie: '' } }), accessEnv)
  assert.equal(accessPasskeyRes.status, 401)
})

test('Mastodon OAuth PKCE login accepts any local account on the configured instance', async () => {
  const db = createD1Database()
  const env = createEnv(db)
  const { jar, req } = createClient(app, env)
  let tokenBody = null
  let revoked = false

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://mastodon.example/oauth/token') {
      tokenBody = init.body
      return new Response(JSON.stringify({ access_token: 'mastodon-token', token_type: 'Bearer', scope: 'profile' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    if (u === 'https://mastodon.example/api/v1/accounts/verify_credentials') {
      assert.equal(init.headers.Authorization, 'Bearer mastodon-token')
      return new Response(JSON.stringify({ id: '123', username: 'alice', acct: 'alice', domain: null, display_name: 'Alice', indexable: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    if (u === 'https://mastodon.example/oauth/revoke') {
      revoked = true
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }

  try {
    const startRes = await req('/api/auth/mastodon/start')
    assert.equal(startRes.status, 302)
    const location = new URL(startRes.headers.get('Location'))
    assert.equal(location.origin + location.pathname, 'https://mastodon.example/oauth/authorize')
    assert.equal(location.searchParams.get('client_id'), env.MASTODON_CLIENT_ID)
    assert.equal(location.searchParams.get('response_type'), 'code')
    assert.equal(location.searchParams.get('code_challenge_method'), 'S256')
    assert.ok(location.searchParams.get('code_challenge'))
    const state = location.searchParams.get('state')
    assert.ok(jar.get('mastodon_oauth'))

    const wrongStateRes = await req('/api/auth/mastodon/callback?code=abc&state=wrong')
    assert.equal(wrongStateRes.status, 302)
    assert.ok(wrongStateRes.headers.get('Location').includes('auth_error='))

    const startRes2 = await req('/api/auth/mastodon/start')
    const loc2 = new URL(startRes2.headers.get('Location'))
    const state2 = loc2.searchParams.get('state')
    const callbackRes = await req('/api/auth/mastodon/callback?code=auth-code&state=' + encodeURIComponent(state2))
    assert.equal(callbackRes.status, 302)
    assert.equal(callbackRes.headers.get('Location'), '/?login=mastodon')
    assert.ok(jar.get('session'))
    assert.equal(jar.get('mastodon_oauth'), undefined)
    assert.ok(tokenBody)
    const tokenParams = String(tokenBody)
    assert.ok(tokenParams.includes('grant_type=authorization_code'))
    assert.ok(tokenParams.includes('code_verifier='))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(revoked, true)

    const authData = await (await req('/api/auth')).json()
    assert.equal(authData.authenticated, true)
    assert.equal(authData.role, 'admin')
    assert.equal(authData.username, 'alice')
    assert.equal(authData.method, 'mastodon')
    assert.equal(authData.acct, 'alice')
    assert.equal(authData.hasPassword, false)

    const logoutRes = await req('/api/auth', { method: 'DELETE' })
    assert.equal(logoutRes.status, 200)
    assert.equal((await (await req('/api/auth')).json()).authenticated, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Mastodon OAuth rejects accounts from another instance', async () => {
  const db = createD1Database()
  const env = createEnv(db)
  const { req } = createClient(app, env)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://mastodon.example/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'mastodon-token' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === 'https://mastodon.example/api/v1/accounts/verify_credentials') {
      return new Response(JSON.stringify({ id: '9', username: 'bob', acct: 'bob@remote.example', domain: 'remote.example' }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    }
    if (u === 'https://mastodon.example/oauth/revoke') return new Response('{}', { status: 200 })
    return originalFetch(url, init)
  }
  try {
    const start = await (await req('/api/auth/mastodon/start')).headers.get('Location')
    const state = new URL(start).searchParams.get('state')
    const res = await req('/api/auth/mastodon/callback?code=abc&state=' + encodeURIComponent(state))
    assert.equal(res.status, 302)
    assert.ok(res.headers.get('Location').includes('auth_error='))
    assert.equal((await (await req('/api/auth')).json()).authenticated, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Signed-in local account can bind a Mastodon identity without creating another user', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '' }
  const { jar, req } = createClient(app, env)

  const register = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'localuser', password: 'bind-password-123' }),
  })
  assert.equal(register.status, 200)
  assert.equal((await register.json()).role, 'admin')
  const userId = Number(jar.get('session') ? 1 : 0)

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://mastodon.example/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'link-token', token_type: 'Bearer', scope: 'profile' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === 'https://mastodon.example/api/v1/accounts/verify_credentials') {
      return new Response(JSON.stringify({ id: '777', username: 'bob', acct: 'bob', domain: null, indexable: true, avatar: 'https://cdn.example/bob.png' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === 'https://mastodon.example/oauth/revoke') return new Response('{}', { status: 200 })
    return originalFetch(url, init)
  }
  try {
    const start = await req('/api/auth/mastodon/start')
    assert.equal(start.status, 302)
    const loc = new URL(start.headers.get('Location'))
    const state = loc.searchParams.get('state')
    const callback = await req('/api/auth/mastodon/callback?code=code1&state=' + encodeURIComponent(state))
    assert.equal(callback.status, 302)
    const authData = await (await req('/api/auth')).json()
    assert.equal(authData.authenticated, true)
    assert.equal(authData.username, 'localuser')
    const identities = await (await req('/api/auth/identities')).json()
    assert.equal(identities.identities.length, 1)
    assert.equal(identities.identities[0].acct, 'bob')
    assert.equal(identities.identities[0].avatar, 'https://cdn.example/bob.png')
    const userCount = await db.prepare('SELECT COUNT(*) AS c FROM users').first()
    assert.equal(Number(userCount.c), 1)
    const identityRow = await db.prepare('SELECT * FROM user_identities').first()
    assert.equal(Number(identityRow.user_id), Number(await db.prepare('SELECT id FROM users WHERE username_lower = ?').bind('localuser').first().then((r) => r.id)))
    assert.ok(userId)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Mastodon account status sync stores public indexable statuses and resumes incrementally', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), MASTODON_ACCOUNT: '' }
  const now = Date.now()
  await db.prepare(
    `INSERT INTO users (username, username_lower, role, webauthn_user_handle, created_at, updated_at)
     VALUES ('alice', 'alice', 'user', 'handle-alice-123456', ?, ?)`,
  ).bind(now, now).run()
  const userId = (await db.prepare("SELECT id FROM users WHERE username_lower = 'alice'").first()).id
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'sync-access-token')
  await db.prepare(
    `INSERT INTO user_identities (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '88', 'alice', 'alice', ?, 'profile read:statuses', 1, ?, ?)`,
  ).bind(userId, encrypted, now, now).run()
  let identity = await db.prepare('SELECT * FROM user_identities').first()

  const account = { id: '88', username: 'alice', acct: 'alice', domain: null, indexable: true, url: 'https://mastodon.example/@alice', avatar: 'https://cdn.example/a.png' }
  const status = (id, content) => ({
    id,
    created_at: '2026-12-10T00:00:00.000Z',
    content: `<p>${content}</p>`,
    visibility: 'public',
    url: `https://mastodon.example/@alice/${id}`,
    tags: [{ name: 'sync' }],
    account,
    media_attachments: [],
    poll: null,
    card: null,
  })
  let calls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    if (u.origin === 'https://mastodon.example' && u.pathname === '/api/v1/accounts/88/statuses') {
      calls += 1
      assert.equal(init.headers.Authorization, 'Bearer sync-access-token')
      if (calls === 1) {
        return new Response(JSON.stringify([status('902', 'History newest'), status('901', 'History older')]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify([status('903', 'Brand new status'), status('902', 'History newest')]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (String(url).includes('challenges.cloudflare.com')) return new Response(JSON.stringify({ success: false }))
    return originalFetch(url, init)
  }
  try {
    const first = await syncMastodonIdentity(env, identity, { maxPages: 1 })
    assert.equal(first.historyComplete, true)
    assert.equal(first.synced, 2)
    identity = await db.prepare('SELECT * FROM user_identities').first()
    assert.equal(identity.history_complete, 1)
    assert.equal(identity.latest_status_id, '902')
    const rows = await db.prepare('SELECT mastodon_id, content FROM statuses ORDER BY mastodon_id DESC').all()
    assert.deepEqual(rows.results.map((r) => r.mastodon_id), ['902', '901'])
    assert.equal(rows.results[0].content, 'History newest')

    const second = await syncMastodonIdentity(env, identity, { maxPages: 1 })
    assert.equal(second.synced, 1)
    identity = await db.prepare('SELECT * FROM user_identities').first()
    assert.equal(identity.latest_status_id, '903')
    const rows2 = await db.prepare('SELECT mastodon_id, content FROM statuses ORDER BY mastodon_id DESC').all()
    assert.deepEqual(rows2.results.map((r) => r.mastodon_id), ['903', '902', '901'])
    assert.equal(rows2.results[0].content, 'Brand new status')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('REGISTRATION_ENABLED=false still allows creating the first account, then closes registration', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '', REGISTRATION_ENABLED: 'false' }
  const { jar, req } = createClient(app, env)

  const config = await (await req('/api/config')).json()
  assert.equal(config.registrationEnabled, true)

  const first = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'bootstrapadmin', password: 'wznoo-syzv-524' }),
  })
  assert.equal(first.status, 200)
  assert.equal((await first.json()).role, 'admin')
  assert.ok(jar.get('session'))

  const auth = await (await req('/api/auth')).json()
  assert.equal(auth.registrationEnabled, false)

  await req('/api/auth', { method: 'DELETE' })
  const second = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'seconduser', password: 'qufqw-xhvg-810' }),
  })
  assert.equal(second.status, 403)
  assert.equal((await second.json()).code, 'REGISTRATION_DISABLED')
})

test('REGISTRATION_ENABLED=false blocks new registrations and Mastodon auto-provisioning', async () => {
  const db = createD1Database()
  const baseEnv = { ...createEnv(db), TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '' }
  const first = createClient(app, baseEnv)
  const register = await first.req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'adminuser', password: 'qyvtm-qojv-836' }),
  })
  assert.equal(register.status, 200)
  await first.req('/api/auth', { method: 'DELETE' })

  const env = { ...baseEnv, REGISTRATION_ENABLED: 'false' }
  const { jar, req } = createClient(app, env)
  const config = await (await req('/api/config')).json()
  assert.equal(config.registrationEnabled, false)
  const auth = await (await req('/api/auth')).json()
  assert.equal(auth.registrationEnabled, false)

  const blocked = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newuser', password: 'qyvtm-qojv-837' }),
  })
  assert.equal(blocked.status, 403)
  assert.equal((await blocked.json()).code, 'REGISTRATION_DISABLED')

  const login = await req('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'adminuser', password: 'qyvtm-qojv-836' }),
  })
  assert.equal(login.status, 200)
  await req('/api/auth', { method: 'DELETE' })

  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u === 'https://mastodon.example/oauth/token') {
      return new Response(JSON.stringify({ access_token: 'disabled-reg-token', scope: 'profile' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === 'https://mastodon.example/api/v1/accounts/verify_credentials') {
      return new Response(JSON.stringify({ id: '999', username: 'newbie', acct: 'newbie', domain: null, indexable: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    if (u === 'https://mastodon.example/oauth/revoke') return new Response('{}', { status: 200 })
    return originalFetch(url, init)
  }
  try {
    const start = await req('/api/auth/mastodon/start')
    const state = new URL(start.headers.get('Location')).searchParams.get('state')
    const callback = await req('/api/auth/mastodon/callback?code=c1&state=' + encodeURIComponent(state))
    assert.equal(callback.status, 302)
    assert.ok(callback.headers.get('Location').includes('auth_error='))
    assert.equal(jar.get('session'), undefined)
    const count = await db.prepare('SELECT COUNT(*) AS c FROM users').first()
    assert.equal(Number(count.c), 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Account username can be changed and TOTP 2FA protects password login with replay protection and recovery codes', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '' }
  const { jar, req } = createClient(app, env)

  const register = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'oldname', password: 'old-fzzp-806' }),
  })
  assert.equal(register.status, 200)

  const renameBad = await req('/api/auth/username', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newname', current_password: 'wrong' }),
  })
  assert.equal(renameBad.status, 401)

  const rename = await req('/api/auth/username', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newname', current_password: 'old-fzzp-806' }),
  })
  assert.equal(rename.status, 200)
  assert.equal((await (await req('/api/auth')).json()).username, 'newname')

  await req('/api/auth', { method: 'DELETE' })
  const oldLogin = await req('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'oldname', password: 'old-fzzp-806' }),
  })
  assert.equal(oldLogin.status, 401)
  const login = await req('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newname', password: 'old-fzzp-806' }),
  })
  assert.equal(login.status, 200)

  const setup = await req('/api/auth/2fa/setup', { method: 'POST' })
  assert.equal(setup.status, 200)
  const setupData = await setup.json()
  assert.match(setupData.secret, /^[A-Z2-7]+$/)
  assert.ok(setupData.otpauthUri.startsWith('otpauth://totp/'))
  const currentCode = await generateTotpCode(setupData.secret)
  const enable = await req('/api/auth/2fa/enable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: currentCode }),
  })
  assert.equal(enable.status, 200)
  const enableData = await enable.json()
  assert.equal(enableData.recoveryCodes.length, 10)
  assert.equal((await (await req('/api/auth')).json()).twoFactorEnabled, true)

  await req('/api/auth', { method: 'DELETE' })
  const login2fa = await req('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newname', password: 'old-fzzp-806' }),
  })
  assert.equal(login2fa.status, 401)
  const challengeData = await login2fa.json()
  assert.equal(challengeData.code, 'TWO_FACTOR_REQUIRED')
  assert.ok(challengeData.challengeToken)

  const replay = await req('/api/auth/2fa/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge_token: challengeData.challengeToken, code: currentCode }),
  })
  assert.equal(replay.status, 401)

  const nextCode = await generateTotpCode(setupData.secret, Date.now() + 30000)
  const verify = await req('/api/auth/2fa/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge_token: challengeData.challengeToken, code: nextCode }),
  })
  assert.equal(verify.status, 200)
  assert.ok(jar.get('session'))

  await req('/api/auth', { method: 'DELETE' })
  const loginRecovery = await req('/api/auth', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'newname', password: 'old-fzzp-806' }),
  })
  const recoveryChallenge = await loginRecovery.json()
  const recoveryVerify = await req('/api/auth/2fa/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ challenge_token: recoveryChallenge.challengeToken, code: enableData.recoveryCodes[0] }),
  })
  assert.equal(recoveryVerify.status, 200)

  const disable = await req('/api/auth/2fa/disable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'old-fzzp-806', code: enableData.recoveryCodes[1] }),
  })
  assert.equal(disable.status, 200)
  assert.equal((await (await req('/api/auth')).json()).twoFactorEnabled, false)
})

test('Manual Mastodon sync fetches new top status even while history is incomplete', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), MASTODON_ACCOUNT: '' }
  const now = Date.now()
  await db.prepare(
    `INSERT INTO users (username, username_lower, role, webauthn_user_handle, created_at, updated_at)
     VALUES ('historyuser', 'historyuser', 'user', 'handle-history-12345', ?, ?)`,
  ).bind(now, now).run()
  const user = await db.prepare("SELECT id FROM users WHERE username_lower = 'historyuser'").first()
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'history-token')
  await db.prepare(
    `INSERT INTO user_identities
      (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '55', 'historyuser', 'historyuser', ?, 'profile read:statuses', 1, ?, ?)`,
  ).bind(user.id, encrypted, now, now).run()
  let identity = await db.prepare('SELECT * FROM user_identities').first()

  const account = { id: '55', username: 'historyuser', acct: 'historyuser', domain: null, indexable: true, url: 'https://mastodon.example/@historyuser', avatar: '' }
  const makeStatus = (id) => ({
    id,
    created_at: '2026-12-10T00:00:00.000Z',
    content: `<p>status ${id}</p>`,
    visibility: 'public',
    url: `https://mastodon.example/@historyuser/${id}`,
    tags: [],
    account,
    media_attachments: [],
    poll: null,
    card: null,
  })
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    if (u.origin === 'https://mastodon.example' && u.pathname === '/api/v1/accounts/55/statuses') {
      calls += 1
      if (calls === 1) {
        // initial latest page is full (40), so history cursor is set and history is not complete
        const rows = Array.from({ length: 40 }, (_, i) => makeStatus(String(100 - i)))
        return new Response(JSON.stringify(rows), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (calls === 2) {
        const older = Array.from({ length: 40 }, (_, i) => makeStatus(String(60 - i)))
        return new Response(JSON.stringify(older), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      // second click: first latest page has a brand new status plus known latest 100
      if (u.searchParams.get('max_id') === null) {
        return new Response(JSON.stringify([makeStatus('200'), makeStatus('100')]), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }
  try {
    const first = await syncMastodonIdentity(env, identity, { maxPages: 2 })
    assert.equal(first.synced >= 40, true)
    identity = await db.prepare('SELECT * FROM user_identities').first()
    assert.equal(identity.history_complete, 0)
    assert.ok(identity.history_cursor)

    const second = await syncMastodonIdentity(env, identity, { maxPages: 2 })
    assert.equal(second.synced >= 1, true)
    const row = await db.prepare("SELECT * FROM statuses WHERE mastodon_id = '200'").first()
    assert.ok(row)
    assert.equal(row.content, 'status 200')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Historical range sync respects date range, count limit, and reblog/reply options without touching history cursor', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), MASTODON_ACCOUNT: '' }
  const now = Date.now()
  await db.prepare(
    `INSERT INTO users (username, username_lower, role, webauthn_user_handle, created_at, updated_at)
     VALUES ('rangeuser', 'rangeuser', 'user', 'handle-range-1234567', ?, ?)`,
  ).bind(now, now).run()
  const user = await db.prepare("SELECT id FROM users WHERE username_lower = 'rangeuser'").first()
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'range-token')
  await db.prepare(
    `INSERT INTO user_identities
      (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, sync_replies, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '66', 'rangeuser', 'rangeuser', ?, 'profile read:statuses', 1, 0, ?, ?)`,
  ).bind(user.id, encrypted, now, now).run()
  const identity = await db.prepare('SELECT * FROM user_identities').first()
  const account = { id: '66', username: 'rangeuser', acct: 'rangeuser', domain: null, indexable: true, url: 'https://mastodon.example/@rangeuser', avatar: 'https://cdn.example/range.png' }
  const makeStatus = (id, createdAt, content, extra = {}) => ({
    id,
    created_at: createdAt,
    content: `<p>${content}</p>`,
    visibility: 'public',
    url: `https://mastodon.example/@rangeuser/${id}`,
    tags: [],
    account,
    media_attachments: [],
    poll: null,
    card: null,
    ...extra,
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    if (u.origin === 'https://mastodon.example' && u.pathname === '/api/v1/accounts/66/statuses') {
      assert.equal(u.searchParams.get('exclude_replies'), 'true')
      return new Response(JSON.stringify([
        makeStatus('401', '2024-01-15T10:00:00.000Z', 'Reply in range', { in_reply_to_id: '1' }),
        makeStatus('402', '2024-02-15T10:00:00.000Z', 'Too new'),
        makeStatus('403', '2024-01-20T10:00:00.000Z', 'In range ok'),
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }
  try {
    const result = await syncMastodonHistoricalRange(env, identity, {
      fromDate: '2024-01-01',
      toDate: '2024-01-31',
      maxStatuses: 1,
    })
    assert.equal(result.synced, 1)
    assert.equal(result.reachedLimit, true)
    const rows = await db.prepare('SELECT mastodon_id, content FROM statuses').all()
    assert.deepEqual(rows.results.map((r) => r.mastodon_id), ['403'])
    assert.equal(rows.results[0].content, 'In range ok')
    const updated = await db.prepare('SELECT * FROM user_identities').first()
    assert.equal(updated.history_cursor, '')
    assert.equal(updated.latest_status_id, '')
    assert.equal(updated.avatar, 'https://cdn.example/range.png')
    assert.ok(updated.last_sync_at)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Manual sync endpoint runs Mastodon sync without ReferenceError and validates date range', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), TURNSTILE_SITE_KEY: '', TURNSTILE_SECRET_KEY: '', MASTODON_ACCOUNT: '' }
  const { req } = createClient(app, env)
  const reg = await req('/api/auth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'syncapi', password: 'sync-eipk-249' }),
  })
  assert.equal(reg.status, 200)
  const userId = (await db.prepare("SELECT id FROM users WHERE username_lower = 'syncapi'").first()).id
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'sync-api-token')
  const now = Date.now()
  await db.prepare(
    `INSERT INTO user_identities
      (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '99', 'syncapi', 'syncapi', ?, 'profile read:statuses', 1, ?, ?)`,
  ).bind(userId, encrypted, now, now).run()
  const identity = await db.prepare('SELECT id FROM user_identities').first()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://mastodon.example/api/v1/accounts/99/statuses')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }
  try {
    const invalid = await req('/api/auth/identities/' + identity.id + '/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from_date: '2024-02-01', to_date: '2024-01-01' }),
    })
    assert.equal(invalid.status, 400)
    const ok = await req('/api/auth/identities/' + identity.id + '/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(ok.status, 200)
    const data = await ok.json()
    assert.equal(data.success, true)
    assert.equal(data.mode, 'history')
    const identitiesData = await (await req('/api/auth/identities')).json()
    assert.ok(identitiesData.syncUsage)
    assert.equal(identitiesData.syncUsage.budget, 60000)
    assert.equal(identitiesData.syncUsage.rowsWritten, 0)
    assert.equal(identitiesData.identities[0].activeJob, null)

    await db.prepare('UPDATE user_identities SET last_sync_at = 0 WHERE id = ?').bind(identity.id).run()
    const budgetRes = await req('/api/auth/identities/' + identity.id + '/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'budget' }),
    })
    assert.equal(budgetRes.status, 200)
    const budgetData = await budgetRes.json()
    assert.equal(budgetData.mode, 'budget')
    assert.equal(budgetData.jobStatus, 'completed')
    assert.ok(budgetData.activeJob)
    assert.equal(budgetData.activeJob.status, 'completed')
    await db.prepare('UPDATE user_identities SET last_sync_at = 0 WHERE id = ?').bind(identity.id).run()
    const invalidMode = await req('/api/auth/identities/' + identity.id + '/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'unknown' }),
    })
    assert.equal(invalidMode.status, 400)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Budget sync pauses at daily write limit and resumes from saved cursor on the next day', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), MASTODON_ACCOUNT: '', SYNC_DAILY_WRITE_BUDGET: '10' }
  const now = Date.parse('2026-12-18T10:00:00.000Z')
  await db.prepare(
    `INSERT INTO users (username, username_lower, role, webauthn_user_handle, created_at, updated_at)
     VALUES ('budgetuser', 'budgetuser', 'user', 'handle-budget-1234567', ?, ?)`,
  ).bind(now, now).run()
  const user = await db.prepare("SELECT id FROM users WHERE username_lower = 'budgetuser'").first()
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'budget-token')
  await db.prepare(
    `INSERT INTO user_identities
      (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '77', 'budgetuser', 'budgetuser', ?, 'profile read:statuses', 1, ?, ?)`,
  ).bind(user.id, encrypted, now, now).run()
  const identity = await db.prepare('SELECT * FROM user_identities').first()
  const account = { id: '77', username: 'budgetuser', acct: 'budgetuser', domain: null, indexable: true, url: 'https://mastodon.example/@budgetuser', avatar: '' }
  const makeStatus = (id) => ({
    id,
    created_at: '2026-12-10T00:00:00.000Z',
    content: `<p>budget status ${id}</p>`,
    visibility: 'public',
    url: `https://mastodon.example/@budgetuser/${id}`,
    tags: [],
    account,
    media_attachments: [],
    poll: null,
    card: null,
  })
  const allRows = Array.from({ length: 40 }, (_, i) => makeStatus(String(100 - i)))
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    if (u.origin === 'https://mastodon.example' && u.pathname === '/api/v1/accounts/77/statuses') {
      const maxId = u.searchParams.get('max_id') || ''
      calls.push(maxId)
      if (!maxId) return new Response(JSON.stringify(allRows), { status: 200, headers: { 'Content-Type': 'application/json' } })
      if (maxId === '81') {
        return new Response(JSON.stringify(allRows.slice(20)), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }
  try {
    const first = await syncMastodonHistoricalRange(env, identity, { mode: 'budget', now })
    assert.equal(first.inserted, 20)
    assert.equal(first.jobStatus, 'paused')
    assert.equal(first.budgetReached, true)
    assert.equal(first.activeJob.cursor, '81')
    assert.equal(first.budgetRemaining, 0)
    const job = await db.prepare('SELECT * FROM sync_import_jobs').first()
    assert.equal(job.status, 'paused')
    assert.equal(job.cursor, '81')
    assert.equal(job.imported, 20)
    const usage = await db.prepare('SELECT * FROM sync_daily_usage').first()
    assert.ok(usage.rows_written >= 22)

    const second = await syncMastodonHistoricalRange(env, identity, {
      mode: 'budget',
      now: now + 24 * 60 * 60 * 1000,
    })
    assert.equal(second.inserted, 20)
    assert.equal(second.jobStatus, 'completed')
    assert.equal(second.activeJob.status, 'completed')
    assert.deepEqual(calls, ['', '81'])
    const count = await db.prepare('SELECT COUNT(*) AS n FROM statuses').first()
    assert.equal(count.n, 40)
    const usageDates = await db.prepare('SELECT usage_date FROM sync_daily_usage ORDER BY usage_date').all()
    assert.equal(usageDates.results.length, 2)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Historical sync updates only statuses whose edited_at changed and skips unchanged rows', async () => {
  const db = createD1Database()
  const env = { ...createEnv(db), MASTODON_ACCOUNT: '' }
  const now = Date.now()
  await db.prepare(
    `INSERT INTO users (username, username_lower, role, webauthn_user_handle, created_at, updated_at)
     VALUES ('edituser', 'edituser', 'user', 'handle-edit-123456789', ?, ?)`,
  ).bind(now, now).run()
  const user = await db.prepare("SELECT id FROM users WHERE username_lower = 'edituser'").first()
  const encrypted = await encryptSecret(env.SESSION_SECRET, 'edit-token')
  await db.prepare(
    `INSERT INTO user_identities
      (user_id, provider, instance, provider_account_id, acct, username, access_token_encrypted, token_scope, indexable, created_at, updated_at)
     VALUES (?, 'mastodon', 'mastodon.example', '78', 'edituser', 'edituser', ?, 'profile read:statuses', 1, ?, ?)`,
  ).bind(user.id, encrypted, now, now).run()
  const identity = await db.prepare('SELECT * FROM user_identities').first()
  await db.prepare(
    `INSERT INTO statuses (mastodon_id, content, raw_date, edited_at) VALUES
      ('501', 'Old content', '2024-01-15T00:00:00.000Z', '2024-01-01T00:00:00.000Z'),
      ('502', 'Unchanged content', '2024-01-15T00:00:00.000Z', '')`,
  ).run()
  const account = { id: '78', username: 'edituser', acct: 'edituser', domain: null, indexable: true, url: 'https://mastodon.example/@edituser', avatar: '' }
  const makeStatus = (id, content, extra = {}) => ({
    id,
    created_at: '2024-01-15T00:00:00.000Z',
    content: `<p>${content}</p>`,
    visibility: 'public',
    url: `https://mastodon.example/@edituser/${id}`,
    tags: [],
    account,
    media_attachments: [],
    poll: null,
    card: null,
    ...extra,
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    if (u.origin === 'https://mastodon.example' && u.pathname === '/api/v1/accounts/78/statuses') {
      return new Response(JSON.stringify([
        makeStatus('501', 'Edited content', { edited_at: '2024-01-02T00:00:00.000Z' }),
        makeStatus('502', 'Unchanged content'),
        makeStatus('503', 'Brand new'),
      ]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    return originalFetch(url, init)
  }
  try {
    const result = await syncMastodonHistoricalRange(env, identity, {
      fromDate: '2024-01-01',
      toDate: '2024-01-31',
      maxStatuses: 500,
    })
    assert.equal(result.inserted, 1)
    assert.equal(result.updated, 1)
    assert.equal(result.skipped, 1)
    assert.equal(result.synced, 2)
    assert.equal(result.rowsWritten, 2)
    const edited = await db.prepare("SELECT content, edited_at FROM statuses WHERE mastodon_id = '501'").first()
    assert.equal(edited.content, 'Edited content')
    assert.equal(edited.edited_at, '2024-01-02T00:00:00.000Z')
    const unchanged = await db.prepare("SELECT content FROM statuses WHERE mastodon_id = '502'").first()
    assert.equal(unchanged.content, 'Unchanged content')
    const inserted = await db.prepare("SELECT content FROM statuses WHERE mastodon_id = '503'").first()
    assert.equal(inserted.content, 'Brand new')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Health, unknown API paths, and config expose expected public behavior', async () => {
  const db = createD1Database()
  const env = createEnv(db)
  const { req } = createClient(app, env)
  const health = await req('/health')
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true })
  const missing = await req('/api/does-not-exist')
  assert.equal(missing.status, 404)
  assert.deepEqual(await missing.json(), { error: 'Not Found' })
  const config = await (await req('/api/config')).json()
  assert.equal(config.publicSearch, true)
  assert.equal(config.mastodonLoginEnabled, true)
})
