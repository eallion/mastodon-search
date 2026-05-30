import 'dotenv/config'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const stateFile = path.join(__dirname, '.sync-state.json')
const lockFile = path.join(__dirname, '.sync.lock')

const pool = new pg.Pool({
  host: process.env.PGHOST || 'localhost',
  port: Number.parseInt(process.env.PGPORT || '5432', 10),
  database: process.env.PGDATABASE || 'mastodon',
  user: process.env.PGUSER || 'mastodon',
  password: process.env.PGPASSWORD || '',
  max: 2,
})
pool.on('error', (err) => console.error('PG pool error:', err.message))

const WORKER_URL = (process.env.WORKER_URL || '').replace(/\/+$/, '')
const BACKFILL_KEY = process.env.BACKFILL_KEY || ''
const BATCH_SIZE = Number.parseInt(process.env.BATCH_SIZE || '100', 10)
const MODE = process.argv[2] || 'incremental'

function fail(message) {
  console.error(`Fatal: ${message}`)
  process.exitCode = 1
  throw new Error(message)
}

function stripHtml(html) {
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
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .trim()
}

function workerHeaders() {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${BACKFILL_KEY}`,
  }
  const hasAccessId = Boolean(process.env.CF_ACCESS_CLIENT_ID)
  const hasAccessSecret = Boolean(process.env.CF_ACCESS_CLIENT_SECRET)
  if (hasAccessId !== hasAccessSecret) {
    fail('CF_ACCESS_CLIENT_ID 与 CF_ACCESS_CLIENT_SECRET 必须同时配置')
  }
  if (hasAccessId) {
    headers['CF-Access-Client-Id'] = process.env.CF_ACCESS_CLIENT_ID
    headers['CF-Access-Client-Secret'] = process.env.CF_ACCESS_CLIENT_SECRET
  }
  return headers
}

async function requestJson(apiPath, payload) {
  let lastError = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${WORKER_URL}${apiPath}`, {
        method: 'POST',
        headers: workerHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30000),
      })
      if (res.ok) return await res.json()
      const text = await res.text().catch(() => '')
      lastError = new Error(`${apiPath} -> HTTP ${res.status} ${text.slice(0, 200)}`)
      if (res.status >= 400 && res.status < 500) throw lastError
    } catch (err) {
      lastError = err
      if (err.message && /HTTP 4\d\d/.test(err.message)) throw err
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt * 2000))
  }
  throw lastError || new Error(`${apiPath} failed`)
}

async function resolveAccountId(username) {
  if (!username) return null
  const { rows } = await pool.query(
    'SELECT id FROM accounts WHERE username = $1 AND domain IS NULL LIMIT 1',
    [username],
  )
  return rows.length > 0 ? rows[0].id : null
}

function buildPayload(row, accountUrlFallback) {
  const accountUrl = row.account_url || accountUrlFallback
  return {
    mastodon_id: String(row.id),
    content: stripHtml(row.content || ''),
    raw_date: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    in_reply_to_id: row.in_reply_to_id ? String(row.in_reply_to_id) : '',
    account_username: row.username,
    account_display_name: row.display_name || row.username,
    account_avatar: row.account_avatar || '',
    account_url: accountUrl,
    tags: row.tags || '',
    status_url: row.url || (accountUrl ? `${accountUrl}/${row.id}` : ''),
    language: row.language || '',
    sensitive: Boolean(row.sensitive),
    spoiler_text: row.spoiler_text || '',
    edited_at: row.edited_at instanceof Date ? row.edited_at.toISOString() : (row.edited_at || ''),
    has_media: Boolean(row.has_media),
    has_poll: Boolean(row.has_poll),
    has_embed: false,
  }
}

async function* readStatuses({ accountId, mode = 'id', afterId = 0, editedAfter = null }) {
  let cursorId = 0
  let total = 0
  while (true) {
    const params = []
    let sql = `
      SELECT s.id, s.text AS content, s.created_at, s.in_reply_to_id,
             s.language, s.sensitive, s.spoiler_text, s.edited_at,
             a.username, a.display_name, COALESCE(a.url, '') AS account_url,
             COALESCE(a.avatar_remote_url, '') AS account_avatar,
             COALESCE(string_agg(DISTINCT t.name, ','), '') AS tags,
             EXISTS (SELECT 1 FROM media_attachments ma WHERE ma.status_id = s.id) AS has_media,
             EXISTS (SELECT 1 FROM polls p WHERE p.status_id = s.id) AS has_poll
      FROM statuses s
      JOIN accounts a ON a.id = s.account_id
      LEFT JOIN statuses_tags st ON st.status_id = s.id
      LEFT JOIN tags t ON t.id = st.tag_id
      WHERE s.visibility = 0 AND s.reblog_of_id IS NULL
        AND a.domain IS NULL AND a.indexable = true
    `
    if (accountId) {
      params.push(accountId)
      sql += ` AND s.account_id = $${params.length}`
    }
    if (mode === 'edited') {
      params.push(editedAfter, cursorId)
      sql += ` AND s.edited_at > $${params.length - 1}::timestamptz AND s.id > $${params.length}`
    } else {
      const minId = cursorId > 0 ? cursorId : afterId
      params.push(minId)
      sql += ` AND s.id > $${params.length}`
    }
    sql += ` GROUP BY s.id, a.username, a.display_name, a.url, a.avatar_remote_url`
    sql += ` ORDER BY s.id ASC LIMIT $${params.length + 1}`
    params.push(BATCH_SIZE)

    const { rows } = await pool.query(sql, params)
    if (rows.length === 0) break
    total += rows.length
    yield rows
    cursorId = rows[rows.length - 1].id
    console.error(`  Read ${total} statuses...`)
  }
}

async function pushFull(accountId, accountUrlFallback) {
  const { run_id: runId, started_at: startedAt } = await requestJson('/api/sync/start', {})
  console.log(`Reconcile run ${runId} started at ${startedAt}`)
  let totalSent = 0
  for await (const batch of readStatuses({ accountId })) {
    const statuses = batch.map((row) => buildPayload(row, accountUrlFallback))
    for (let i = 0; i < statuses.length; i += BATCH_SIZE) {
      const chunk = statuses.slice(i, i + BATCH_SIZE)
      const data = await requestJson('/api/sync/batch', { run_id: runId, statuses: chunk })
      totalSent += data.inserted
      console.error(`Sent ${data.inserted} statuses (total: ${totalSent})`)
    }
  }
  const committed = await requestJson('/api/sync/commit', { run_id: runId, started_at: startedAt })
  console.log(`Reconcile complete: upserted=${totalSent}, deleted=${committed.deleted}`)
}

async function pushIncremental(accountId, accountUrlFallback) {
  if (!fs.existsSync(stateFile)) {
    fail('缺少 .sync-state.json，请先执行 full 或 reconcile 初始化状态')
  }
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
  const afterId = Number(state.lastId || 0)
  const editedAfter = state.lastEditedAt || null
  let maxId = afterId
  let maxEditedAt = editedAfter
  const collected = new Map()

  for await (const batch of readStatuses({ accountId, mode: 'id', afterId })) {
    for (const row of batch) collected.set(String(row.id), row)
  }
  if (editedAfter) {
    for await (const batch of readStatuses({ accountId, mode: 'edited', editedAfter })) {
      for (const row of batch) collected.set(String(row.id), row)
    }
  }

  const statuses = [...collected.values()].map((row) => {
    if (Number(row.id) > maxId) maxId = Number(row.id)
    if (row.edited_at) {
      const iso = row.edited_at instanceof Date ? row.edited_at.toISOString() : String(row.edited_at)
      if (!maxEditedAt || iso > maxEditedAt) maxEditedAt = iso
    }
    return buildPayload(row, accountUrlFallback)
  })

  let totalSent = 0
  for (let i = 0; i < statuses.length; i += BATCH_SIZE) {
    const chunk = statuses.slice(i, i + BATCH_SIZE)
    const data = await requestJson('/api/sync/batch', { statuses: chunk })
    totalSent += data.inserted
    console.error(`Sent ${data.inserted} statuses (total: ${totalSent})`)
  }
  fs.writeFileSync(stateFile, JSON.stringify({ lastId: maxId, lastEditedAt: maxEditedAt }, null, 2))
  console.log(`Incremental complete: upserted=${totalSent}, lastId=${maxId}`)
}

let lockOwned = false

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err.code === 'EPERM'
  }
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, 'wx')
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }))
      fs.closeSync(fd)
      lockOwned = true
      return
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      try {
        const existing = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
        if (existing.pid && isPidAlive(existing.pid)) {
          fail(`另一个同步任务正在运行 (pid=${existing.pid})`)
        }
      } catch (readErr) {
        if (readErr.message && readErr.message.startsWith('另一个同步任务')) throw readErr
      }
      fs.rmSync(lockFile, { force: true })
    }
  }
  fail('无法获取同步锁')
}

function releaseLock() {
  if (!lockOwned) return
  try {
    fs.rmSync(lockFile, { force: true })
  } catch {}
  lockOwned = false
}

async function main() {
  acquireLock()
  if (!WORKER_URL) fail('WORKER_URL is required')
  if (!BACKFILL_KEY) fail('BACKFILL_KEY is required')
  if (!['full', 'incremental', 'reconcile'].includes(MODE)) {
    fail('用法: node scripts/sync.mjs <full|incremental|reconcile>')
  }
  const account = process.env.MASTODON_ACCOUNT
  let accountId = null
  if (account) {
    accountId = await resolveAccountId(account)
    if (accountId) {
      console.error(`Resolved account "${account}" -> id=${accountId}`)
    } else {
      console.error(`Account "${account}" not found, indexing all public statuses`)
    }
  }
  const instance = process.env.MASTODON_INSTANCE || ''
  const accountUrlFallback = account && instance ? `https://${instance.replace(/^https?:\/\//, '')}/@${account}` : ''
  if (MODE === 'incremental') {
    await pushIncremental(accountId, accountUrlFallback)
  } else {
    await pushFull(accountId, accountUrlFallback)
    // Save a baseline state after a successful full/reconcile so incremental can continue.
    const { rows } = await pool.query(
      `SELECT COALESCE(MAX(s.id), 0) AS max_id, COALESCE(MAX(s.edited_at), NULL) AS max_edited
       FROM statuses s JOIN accounts a ON a.id = s.account_id
       WHERE s.visibility = 0 AND s.reblog_of_id IS NULL
         AND a.domain IS NULL AND a.indexable = true` + (accountId ? ' AND s.account_id = $1' : ''),
      accountId ? [accountId] : [],
    )
    const maxId = Number(rows[0]?.max_id || 0)
    const maxEdited = rows[0]?.max_edited instanceof Date ? rows[0].max_edited.toISOString() : (rows[0]?.max_edited || null)
    fs.writeFileSync(stateFile, JSON.stringify({ lastId: maxId, lastEditedAt: maxEdited }, null, 2))
  }
}

main()
  .catch((err) => {
    console.error('Sync failed:', err.message)
    process.exitCode = 1
  })
  .finally(async () => {
    releaseLock()
    await pool.end().catch(() => {})
  })
