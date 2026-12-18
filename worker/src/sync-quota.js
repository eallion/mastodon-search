export const DEFAULT_DAILY_WRITE_BUDGET = 60000
export const ESTIMATED_WRITES_PER_STATUS = 8

export function todayUtcDate(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10)
}

export function getSyncDailyWriteBudget(env) {
  const parsed = Number.parseInt(String(env?.SYNC_DAILY_WRITE_BUDGET ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DAILY_WRITE_BUDGET
  return Math.min(parsed, 100000)
}

export async function readDailyUsage(db, now = Date.now()) {
  const date = todayUtcDate(now)
  const row = await db.prepare(
    `SELECT usage_date, rows_written, statuses_inserted, updated_at
     FROM sync_daily_usage WHERE usage_date = ?`,
  ).bind(date).first()
  return {
    date,
    rowsWritten: Number(row?.rows_written) || 0,
    statusesInserted: Number(row?.statuses_inserted) || 0,
  }
}

export async function recordDailyUsage(db, { date, rowsWritten = 0, statusesInserted = 0, now = Date.now() }) {
  if (!rowsWritten && !statusesInserted) return
  await db.prepare(
    `INSERT INTO sync_daily_usage (usage_date, rows_written, statuses_inserted, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(usage_date) DO UPDATE SET
       rows_written = sync_daily_usage.rows_written + excluded.rows_written,
       statuses_inserted = sync_daily_usage.statuses_inserted + excluded.statuses_inserted,
       updated_at = excluded.updated_at`,
  ).bind(date, rowsWritten, statusesInserted, now).run()
}

export async function getSyncUsageSummary(db, env, now = Date.now()) {
  const date = todayUtcDate(now)
  const usage = await readDailyUsage(db, now)
  const budget = getSyncDailyWriteBudget(env)
  const remaining = Math.max(0, budget - usage.rowsWritten)
  const resetAt = new Date(Date.parse(`${date}T00:00:00.000Z`) + 24 * 60 * 60 * 1000).toISOString()
  return {
    date,
    budget,
    rowsWritten: usage.rowsWritten,
    remaining,
    estimatedStatuses: Math.floor(remaining / ESTIMATED_WRITES_PER_STATUS),
    resetAt,
  }
}

export async function getActiveImportJob(db, identityId) {
  return db.prepare(
    `SELECT * FROM sync_import_jobs
     WHERE identity_id = ? AND status = 'paused'
     ORDER BY id DESC LIMIT 1`,
  ).bind(identityId).first()
}

export async function getActiveImportJobsForUser(db, userId) {
  const { results } = await db.prepare(
    `SELECT * FROM sync_import_jobs
     WHERE user_id = ? AND status = 'paused'
     ORDER BY id DESC`,
  ).bind(userId).all()
  const byIdentity = new Map()
  for (const row of results || []) {
    if (!byIdentity.has(row.identity_id)) byIdentity.set(row.identity_id, row)
  }
  return byIdentity
}

export async function completeActiveImportJobs(db, identityId, now = Date.now()) {
  await db.prepare(
    `UPDATE sync_import_jobs
     SET status = 'completed', updated_at = ?
     WHERE identity_id = ? AND status = 'paused'`,
  ).bind(now, identityId).run()
}

export async function createImportJob(db, { userId, identityId, mode, fromDate = '', toDate = '', now = Date.now() }) {
  const res = await db.prepare(
    `INSERT INTO sync_import_jobs
      (user_id, identity_id, mode, status, from_date, to_date, cursor, created_at, updated_at)
     VALUES (?, ?, ?, 'paused', ?, ?, '', ?, ?)`,
  ).bind(userId, identityId, mode, fromDate, toDate, now, now).run()
  const id = Number(res?.meta?.last_row_id)
  if (!id) throw new Error('Failed to create sync import job')
  return db.prepare('SELECT * FROM sync_import_jobs WHERE id = ?').bind(id).first()
}

export async function updateImportJob(db, jobId, patch = {}, now = Date.now()) {
  const fields = []
  const params = []
  if (patch.cursor !== undefined) {
    fields.push('cursor = ?')
    params.push(patch.cursor)
  }
  if (patch.inserted) {
    fields.push('imported = imported + ?')
    params.push(patch.inserted)
  }
  if (patch.updated) {
    fields.push('updated = updated + ?')
    params.push(patch.updated)
  }
  if (patch.skipped) {
    fields.push('skipped = skipped + ?')
    params.push(patch.skipped)
  }
  if (patch.rowsWritten) {
    fields.push('rows_written = rows_written + ?')
    params.push(patch.rowsWritten)
  }
  if (patch.status) {
    fields.push('status = ?')
    params.push(patch.status)
  }
  fields.push('updated_at = ?')
  params.push(now)
  params.push(jobId)
  await db.prepare(`UPDATE sync_import_jobs SET ${fields.join(', ')} WHERE id = ?`).bind(...params).run()
}

export function toImportJobSummary(job) {
  if (!job) return null
  return {
    id: job.id,
    mode: job.mode,
    status: job.status,
    fromDate: job.from_date || '',
    toDate: job.to_date || '',
    cursor: job.cursor || '',
    imported: Number(job.imported) || 0,
    updated: Number(job.updated) || 0,
    skipped: Number(job.skipped) || 0,
    rowsWritten: Number(job.rows_written) || 0,
    createdAt: job.created_at || null,
    updatedAt: job.updated_at || null,
  }
}
