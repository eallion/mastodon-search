import { getIdentitySyncOptions, normalizeWebhookStatus, upsertStatement } from './status.js'
import { decryptSecret } from './utils.js'

function compareStatusIds(a, b) {
  const sa = String(a || '')
  const sb = String(b || '')
  if (sa.length !== sb.length) return sa.length - sb.length
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

async function fetchStatusPage(baseUrl, accountId, token, maxId, syncOptions, signalTimeoutMs = 15000) {
  const url = new URL(`/api/v1/accounts/${encodeURIComponent(accountId)}/statuses`, baseUrl)
  url.searchParams.set('limit', '40')
  if (maxId) url.searchParams.set('max_id', maxId)
  if (!syncOptions.syncReblogs) url.searchParams.set('exclude_reblogs', 'true')
  if (!syncOptions.syncReplies) url.searchParams.set('exclude_replies', 'true')
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(signalTimeoutMs),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    const snippet = text.replace(/\s+/g, ' ').trim().slice(0, 200)
    const err = new Error(`Mastodon statuses API HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`)
    err.status = res.status
    throw err
  }
  let data
  try {
    data = await res.json()
  } catch {
    throw new Error('Mastodon statuses API returned non-JSON response')
  }
  if (!Array.isArray(data)) throw new Error('Mastodon statuses API returned invalid payload')
  return data
}

async function upsertMastodonStatuses(db, env, identity, statuses, syncOptions) {
  if (!statuses.length) return 0
  const statements = []
  for (const raw of statuses) {
    try {
      const account = raw?.account ? { ...raw.account, indexable: Boolean(identity.indexable) } : raw?.account
      const normalized = normalizeWebhookStatus({ ...raw, account }, env, syncOptions)
      if (normalized) statements.push(upsertStatement(db, normalized))
    } catch (err) {
      console.error(`normalize Mastodon status failed (id=${raw?.id}):`, err?.message || err)
    }
  }
  if (statements.length) await db.batch(statements)
  return statements.length
}

/**
 * Pull a Mastodon account's statuses using the stored OAuth token.
 * Historical statuses are walked backwards via max_id; once history is complete,
 * subsequent runs fetch new statuses from the top until they reach the previous latest id.
 */
export async function syncMastodonIdentity(env, identity, { maxPages = 5 } = {}) {
  if (!identity?.access_token_encrypted) return { synced: 0, pages: 0, skipped: true }
  if (!identity.instance || !identity.provider_account_id) return { synced: 0, pages: 0, skipped: true }
  const token = await decryptSecret(env.SESSION_SECRET, identity.access_token_encrypted)
  if (!token) return { synced: 0, pages: 0, skipped: true }

  const baseUrl = `https://${String(identity.instance).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`
  const db = env.DB
  let pages = 0
  let synced = 0
  let historyComplete = Boolean(identity.history_complete)
  let historyCursor = identity.history_cursor || ''
  let latestId = identity.latest_status_id || ''
  const knownLatest = latestId
  let avatar = identity.avatar || ''
  const syncOptions = getIdentitySyncOptions(identity, env)

  // Always check the top of the account first so a new post is imported on the
  // next manual click even while older history is still being imported.
  let latestCursor = ''
  while (pages < maxPages) {
    const rows = await fetchStatusPage(baseUrl, identity.provider_account_id, token, latestCursor, syncOptions)
    pages += 1
    if (!rows.length) break
    if (rows[0]?.account?.avatar) avatar = rows[0].account.avatar
    let reachedKnown = false
    const fresh = []
    for (const row of rows) {
      if (knownLatest && compareStatusIds(row.id, knownLatest) <= 0) {
        reachedKnown = true
        break
      }
      fresh.push(row)
    }
    if (fresh.length) {
      synced += await upsertMastodonStatuses(db, env, identity, fresh, syncOptions)
      for (const row of fresh) {
        if (row?.id && (!latestId || compareStatusIds(row.id, latestId) > 0)) latestId = String(row.id)
      }
    }

    if (!historyComplete && !historyCursor) {
      if (rows.length < 40) {
        historyComplete = true
      } else {
        historyCursor = String(rows[rows.length - 1].id)
      }
    }

    if (reachedKnown || !historyComplete) break
    if (rows.length < 40) break
    latestCursor = String(rows[rows.length - 1].id)
  }

  // Continue walking older history from the saved max_id cursor.
  while (!historyComplete && pages < maxPages) {
    const rows = await fetchStatusPage(baseUrl, identity.provider_account_id, token, historyCursor, syncOptions)
    pages += 1
    if (!rows.length) {
      historyComplete = true
      break
    }
    if (rows[0]?.account?.avatar) avatar = rows[0].account.avatar
    synced += await upsertMastodonStatuses(db, env, identity, rows, syncOptions)
    if (rows.length < 40) {
      historyComplete = true
      break
    }
    historyCursor = String(rows[rows.length - 1].id)
  }

  await db.prepare(
    `UPDATE user_identities
     SET history_cursor = ?, history_complete = ?, latest_status_id = ?, avatar = ?, last_sync_at = ?, updated_at = ?
     WHERE id = ?`,
  ).bind(
    historyCursor,
    historyComplete ? 1 : 0,
    latestId,
    avatar,
    Date.now(),
    Date.now(),
    identity.id,
  ).run()

  return { synced, pages, historyComplete }
}


/**
 * Import a bounded set of statuses by date range and/or count, starting from
 * the newest statuses. This mode does not change the normal history cursor.
 */
export async function syncMastodonHistoricalRange(env, identity, { fromDate = '', toDate = '', maxStatuses = 500 } = {}) {
  if (!identity?.access_token_encrypted) return { synced: 0, pages: 0, skipped: true }
  if (!identity.instance || !identity.provider_account_id) return { synced: 0, pages: 0, skipped: true }
  const token = await decryptSecret(env.SESSION_SECRET, identity.access_token_encrypted)
  if (!token) return { synced: 0, pages: 0, skipped: true }

  const baseUrl = `https://${String(identity.instance).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`
  const db = env.DB
  const syncOptions = getIdentitySyncOptions(identity, env)
  const limit = Math.min(Math.max(Number.parseInt(maxStatuses, 10) || 500, 1), 500)
  const fromMs = fromDate ? Date.parse(`${fromDate}T00:00:00.000Z`) : null
  const toMs = toDate ? Date.parse(`${toDate}T23:59:59.999Z`) : null
  if ((fromMs !== null && Number.isNaN(fromMs)) || (toMs !== null && Number.isNaN(toMs))) {
    throw new Error('Invalid date range')
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) throw new Error('Invalid date range')

  let cursor = ''
  let pages = 0
  let synced = 0
  let scanned = 0
  let avatar = identity.avatar || ''
  let reachedLimit = false
  const MAX_PAGES = 50

  while (pages < MAX_PAGES && synced < limit) {
    const rows = await fetchStatusPage(baseUrl, identity.provider_account_id, token, cursor, syncOptions)
    pages += 1
    if (!rows.length) break
    if (rows[0]?.account?.avatar) avatar = rows[0].account.avatar
    scanned += rows.length

    const statements = []
    const remaining = limit - synced
    for (const raw of rows) {
      const ts = Date.parse(raw?.created_at || '')
      if (fromMs !== null || toMs !== null) {
        if (Number.isNaN(ts)) continue
        if (fromMs !== null && ts < fromMs) continue
        if (toMs !== null && ts > toMs) continue
      }
      try {
        const account = raw?.account ? { ...raw.account, indexable: Boolean(identity.indexable) } : raw?.account
        const normalized = normalizeWebhookStatus({ ...raw, account }, env, syncOptions)
        if (!normalized) continue
        statements.push(upsertStatement(db, normalized))
      } catch (err) {
        console.error(`normalize Mastodon status failed (id=${raw?.id}):`, err?.message || err)
        continue
      }
      if (statements.length >= remaining) {
        reachedLimit = true
        break
      }
    }
    if (statements.length) {
      await db.batch(statements)
      synced += statements.length
    }
    if (reachedLimit) break
    if (rows.length < 40) break
    const oldestTs = Date.parse(rows[rows.length - 1]?.created_at || '')
    if (fromMs !== null && !Number.isNaN(oldestTs) && oldestTs < fromMs) break
    cursor = String(rows[rows.length - 1].id)
  }

  const truncated = pages >= MAX_PAGES && synced < limit && !reachedLimit
  await db.prepare(
    'UPDATE user_identities SET avatar = ?, last_sync_at = ?, updated_at = ? WHERE id = ?',
  ).bind(avatar, Date.now(), Date.now(), identity.id).run()

  return {
    synced,
    pages,
    scanned,
    historyComplete: Boolean(identity.history_complete),
    manualRange: true,
    reachedLimit,
    truncated,
  }
}
