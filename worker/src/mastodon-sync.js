import { getIdentitySyncOptions, insertStatement, normalizeWebhookStatus, upsertStatement } from './status.js'
import {
  completeActiveImportJobs,
  createImportJob,
  getActiveImportJob,
  getSyncDailyWriteBudget,
  readDailyUsage,
  recordDailyUsage,
  todayUtcDate,
  toImportJobSummary,
  updateImportJob,
} from './sync-quota.js'
import { decryptSecret } from './utils.js'

const WRITE_BATCH_SIZE = 20
const WRITE_BATCH_OVERHEAD = 2
const MAX_HISTORY_PAGES = 50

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

function normalizeMastodonStatus(raw, env, identity, syncOptions) {
  try {
    const account = raw?.account ? { ...raw.account, indexable: Boolean(identity.indexable) } : raw?.account
    return normalizeWebhookStatus({ ...raw, account }, env, syncOptions)
  } catch (err) {
    console.error(`normalize Mastodon status failed (id=${raw?.id}):`, err?.message || err)
    return null
  }
}

function sumRowsWritten(results) {
  return (results || []).reduce((sum, result) => sum + (Number(result?.meta?.rows_written) || 0), 0)
}

/**
 * Insert new statuses and only update existing rows when edited_at changed.
 * Returns actual D1 rows_written from the batch so callers can enforce a budget.
 */
async function writeNormalizedRows(db, rows) {
  if (!rows.length) return { inserted: 0, updated: 0, skipped: 0, rowsWritten: 0 }
  const ids = rows.map((row) => row.mastodon_id)
  const placeholders = ids.map(() => '?').join(',')
  const { results: existingRows } = await db.prepare(
    `SELECT mastodon_id, edited_at FROM statuses WHERE mastodon_id IN (${placeholders})`,
  ).bind(...ids).all()
  const existing = new Map((existingRows || []).map((row) => [row.mastodon_id, row]))

  const statements = []
  const kinds = []
  let skipped = 0
  for (const row of rows) {
    const current = existing.get(row.mastodon_id)
    if (!current) {
      statements.push(insertStatement(db, row))
      kinds.push('insert')
    } else if (String(current.edited_at || '') !== String(row.edited_at || '')) {
      statements.push(upsertStatement(db, row))
      kinds.push('update')
    } else {
      skipped += 1
    }
  }
  if (!statements.length) return { inserted: 0, updated: 0, skipped, rowsWritten: 0 }

  const results = await db.batch(statements)
  let inserted = 0
  let updated = 0
  for (let i = 0; i < results.length; i += 1) {
    const result = results[i]
    const changes = Number(result?.meta?.changes)
    if (changes === 0) {
      skipped += 1
      continue
    }
    if (kinds[i] === 'insert') inserted += 1
    else updated += 1
  }
  return { inserted, updated, skipped, rowsWritten: sumRowsWritten(results) }
}

async function writeNormalizedRowsInChunks(db, rows) {
  const totals = { inserted: 0, updated: 0, skipped: 0, rowsWritten: 0 }
  for (let i = 0; i < rows.length; i += WRITE_BATCH_SIZE) {
    const result = await writeNormalizedRows(db, rows.slice(i, i + WRITE_BATCH_SIZE))
    totals.inserted += result.inserted
    totals.updated += result.updated
    totals.skipped += result.skipped
    totals.rowsWritten += result.rowsWritten
  }
  return totals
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
  let inserted = 0
  let updated = 0
  let skippedCount = 0
  let rowsWritten = 0
  let historyComplete = Boolean(identity.history_complete)
  let historyCursor = identity.history_cursor || ''
  let latestId = identity.latest_status_id || ''
  const knownLatest = latestId
  let avatar = identity.avatar || ''
  const syncOptions = getIdentitySyncOptions(identity, env)

  async function processRows(rows) {
    const normalized = []
    for (const raw of rows) {
      const row = normalizeMastodonStatus(raw, env, identity, syncOptions)
      if (row) normalized.push(row)
    }
    const result = await writeNormalizedRowsInChunks(db, normalized)
    inserted += result.inserted
    updated += result.updated
    skippedCount += result.skipped
    rowsWritten += result.rowsWritten
    synced += result.inserted + result.updated
  }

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
      await processRows(fresh)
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
    await processRows(rows)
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

  if (rowsWritten > 0) {
    await recordDailyUsage(db, {
      date: todayUtcDate(),
      rowsWritten: rowsWritten + 1,
      statusesInserted: inserted,
      now: Date.now(),
    })
  }

  return { synced, inserted, updated, skipped: skippedCount, rowsWritten, pages, historyComplete }
}

/**
 * Import a bounded set of statuses by date range, count, and/or daily write budget.
 * In budget mode a persistent job records the next max_id so the next day can resume.
 */
export async function syncMastodonHistoricalRange(env, identity, options = {}) {
  const {
    fromDate = '',
    toDate = '',
    maxStatuses = 500,
    mode = 'range',
    resume = true,
    restart = false,
    now = Date.now(),
  } = options
  if (!identity?.access_token_encrypted) return { synced: 0, pages: 0, skipped: true }
  if (!identity.instance || !identity.provider_account_id) return { synced: 0, pages: 0, skipped: true }
  const token = await decryptSecret(env.SESSION_SECRET, identity.access_token_encrypted)
  if (!token) return { synced: 0, pages: 0, skipped: true }

  const baseUrl = `https://${String(identity.instance).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`
  const db = env.DB
  const syncOptions = getIdentitySyncOptions(identity, env)
  const isBudgetMode = mode === 'budget'
  const parsedMax = Number.parseInt(maxStatuses, 10)
  const runMax = isBudgetMode
    ? (Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 0)
    : Math.min(Math.max(Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 500, 1), 500)

  const usageDate = isBudgetMode ? todayUtcDate(now) : ''
  let budgetRemaining = null
  if (isBudgetMode) {
    const usage = await readDailyUsage(db, now)
    budgetRemaining = Math.max(0, getSyncDailyWriteBudget(env) - usage.rowsWritten)
  }

  let job = null
  if (isBudgetMode) {
    if (restart || !resume) await completeActiveImportJobs(db, identity.id, now)
    if (resume && !restart) job = await getActiveImportJob(db, identity.id)
    if (!job && budgetRemaining > 0) {
      job = await createImportJob(db, {
        userId: identity.user_id,
        identityId: identity.id,
        mode: 'budget',
        fromDate,
        toDate,
        now,
      })
    }
  }

  const effectiveFromDate = isBudgetMode ? (job?.from_date || fromDate) : fromDate
  const effectiveToDate = isBudgetMode ? (job?.to_date || toDate) : toDate
  const fromMs = effectiveFromDate ? Date.parse(`${effectiveFromDate}T00:00:00.000Z`) : null
  const toMs = effectiveToDate ? Date.parse(`${effectiveToDate}T23:59:59.999Z`) : null
  if ((fromMs !== null && Number.isNaN(fromMs)) || (toMs !== null && Number.isNaN(toMs))) {
    throw new Error('Invalid date range')
  }
  if (fromMs !== null && toMs !== null && fromMs > toMs) throw new Error('Invalid date range')

  if (isBudgetMode && budgetRemaining <= 0) {
    return {
      synced: 0,
      inserted: 0,
      updated: 0,
      skipped: 0,
      rowsWritten: 0,
      pages: 0,
      scanned: 0,
      historyComplete: Boolean(identity.history_complete),
      manualRange: true,
      reachedLimit: false,
      truncated: false,
      budgetReached: true,
      budgetRemaining: 0,
      jobStatus: job ? 'paused' : null,
      activeJob: toImportJobSummary(job),
    }
  }

  let cursor = isBudgetMode ? (job?.cursor || '') : ''
  let savedCursor = cursor
  let pages = 0
  let scanned = 0
  let inserted = 0
  let updated = 0
  let skippedCount = 0
  let rowsWritten = 0
  let processedInRange = 0
  let limitReached = false
  let budgetReached = false
  let truncated = false
  let complete = false
  let reachedFromDate = false
  let avatar = identity.avatar || ''

  let pending = []
  let pendingLastId = savedCursor

  async function flushPending() {
    if (!pending.length) return
    const result = await writeNormalizedRows(db, pending)
    const overhead = isBudgetMode ? WRITE_BATCH_OVERHEAD : 0
    const writes = result.rowsWritten + overhead
    inserted += result.inserted
    updated += result.updated
    skippedCount += result.skipped
    rowsWritten += writes
    pending = []
    savedCursor = pendingLastId
    if (isBudgetMode) {
      await recordDailyUsage(db, {
        date: usageDate,
        rowsWritten: writes,
        statusesInserted: result.inserted,
        now,
      })
      budgetRemaining = Math.max(0, budgetRemaining - writes)
      if (budgetRemaining <= 0) budgetReached = true
      if (job) {
        await updateImportJob(db, job.id, {
          cursor: savedCursor,
          inserted: result.inserted,
          updated: result.updated,
          skipped: result.skipped,
          rowsWritten: writes,
          status: 'paused',
        }, now)
      }
    }
  }

  while (!complete && !budgetReached && !limitReached && pages < MAX_HISTORY_PAGES) {
    if (isBudgetMode && budgetRemaining <= 0) {
      budgetReached = true
      break
    }
    const rows = await fetchStatusPage(baseUrl, identity.provider_account_id, token, cursor, syncOptions)
    pages += 1
    if (!rows.length) {
      complete = true
      break
    }
    if (rows[0]?.account?.avatar) avatar = rows[0].account.avatar
    scanned += rows.length
    reachedFromDate = false
    let pageLastId = savedCursor

    for (const raw of rows) {
      if (isBudgetMode && budgetRemaining <= 0) {
        budgetReached = true
        break
      }
      const rawId = String(raw?.id || '')
      const ts = Date.parse(raw?.created_at || '')
      if (fromMs !== null || toMs !== null) {
        if (Number.isNaN(ts)) {
          if (rawId) pageLastId = rawId
          continue
        }
        if (toMs !== null && ts > toMs) {
          if (rawId) pageLastId = rawId
          continue
        }
        if (fromMs !== null && ts < fromMs) {
          reachedFromDate = true
          break
        }
      }
      const normalized = normalizeMastodonStatus(raw, env, identity, syncOptions)
      if (!normalized) {
        if (rawId) pageLastId = rawId
        continue
      }
      if (runMax > 0 && processedInRange >= runMax) {
        limitReached = true
        break
      }
      processedInRange += 1
      pending.push(normalized)
      if (rawId) {
        pendingLastId = rawId
        pageLastId = rawId
      }
      if (pending.length >= WRITE_BATCH_SIZE) {
        await flushPending()
        if (budgetReached) break
        if (runMax > 0 && processedInRange >= runMax) {
          limitReached = true
          break
        }
      }
    }

    if (pending.length) await flushPending()
    if (!limitReached && runMax > 0 && processedInRange >= runMax) limitReached = true

    if (job && pageLastId && pageLastId !== savedCursor) {
      savedCursor = pageLastId
      await updateImportJob(db, job.id, { cursor: savedCursor, status: 'paused' }, now)
    }

    const reachedEnd = rows.length < 40 || reachedFromDate
    if (reachedEnd) {
      complete = true
      break
    }
    if (budgetReached || limitReached) break
    cursor = pageLastId || cursor
  }

  if (pages >= MAX_HISTORY_PAGES && !complete && !budgetReached && !limitReached) {
    truncated = true
  }

  const jobStatus = isBudgetMode ? (complete ? 'completed' : 'paused') : null
  if (job) {
    await updateImportJob(db, job.id, { cursor: savedCursor, status: jobStatus }, now)
  }

  await db.prepare(
    'UPDATE user_identities SET avatar = ?, last_sync_at = ?, updated_at = ? WHERE id = ?',
  ).bind(avatar, now, now, identity.id).run()

  if (!isBudgetMode && rowsWritten > 0) {
    await recordDailyUsage(db, {
      date: todayUtcDate(now),
      rowsWritten: rowsWritten + 1,
      statusesInserted: inserted,
      now,
    })
  }

  const finalJob = job
    ? await db.prepare('SELECT * FROM sync_import_jobs WHERE id = ?').bind(job.id).first()
    : null

  return {
    synced: inserted + updated,
    inserted,
    updated,
    skipped: skippedCount,
    rowsWritten,
    pages,
    scanned,
    historyComplete: Boolean(identity.history_complete),
    manualRange: true,
    reachedLimit: limitReached,
    truncated,
    budgetReached,
    budgetRemaining: isBudgetMode ? Math.max(0, budgetRemaining) : null,
    jobStatus,
    activeJob: toImportJobSummary(finalJob),
  }
}
