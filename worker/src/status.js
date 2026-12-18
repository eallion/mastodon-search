import { tokenizeForSearch } from './search-tokens.js'
import { formatDate, stripHtml } from './utils.js'

const DEFAULT_AVATAR = '/503b51253dd479ce.png'

export function isPublicVisibility(value) {
  return value === 'public' || value === 0 || value === '0'
}

function parseFlag(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'boolean') return value
  const raw = String(value).trim().toLowerCase()
  if (['false', '0', 'no', 'off'].includes(raw)) return false
  if (['true', '1', 'yes', 'on'].includes(raw)) return true
  return fallback
}

export function getGlobalSyncOptions(env) {
  return {
    syncReblogs: parseFlag(env.SYNC_REBLOGS, false),
    syncReplies: parseFlag(env.SYNC_REPLIES, true),
  }
}

export function getIdentitySyncOptions(identity, env) {
  const global = getGlobalSyncOptions(env)
  if (!identity) return global
  return {
    syncReblogs: identity.sync_reblogs === null || identity.sync_reblogs === undefined
      ? global.syncReblogs
      : Boolean(identity.sync_reblogs),
    syncReplies: identity.sync_replies === null || identity.sync_replies === undefined
      ? global.syncReplies
      : Boolean(identity.sync_replies),
  }
}

export function accountMatchesFilter(account, env) {
  const filter = (env.MASTODON_ACCOUNT || '').trim().toLowerCase()
  if (!filter) return true
  if (!account) return false
  const username = String(account.username || '').toLowerCase()
  const acct = String(account.acct || '').toLowerCase()
  const localPart = acct.includes('@') ? acct.slice(0, acct.indexOf('@')) : acct
  return username === filter || acct === filter || localPart === filter
}

export function isLocalAccount(account, env) {
  if (!account) return false
  const domain = account.domain
  if (!domain) return true
  const instance = (env.MASTODON_INSTANCE || '').toLowerCase()
  return Boolean(instance) && String(domain).toLowerCase() === instance
}

export function isIndexableAccount(account) {
  return account?.indexable === true
}

/**
 * Convert a Mastodon webhook Status entity into a row ready for D1.
 * Returns null when the status should not be indexed.
 */
export function normalizeWebhookStatus(raw, env, options = null) {
  if (!raw || typeof raw !== 'object') return null
  const syncOptions = options || getGlobalSyncOptions(env)
  const owner = raw.account || {}
  if (!isLocalAccount(owner, env)) return null
  if (!isIndexableAccount(owner)) return null
  if (!accountMatchesFilter(owner, env)) return null
  if (!raw.id) return null

  const isReblog = Boolean(raw.reblog)
  if (isReblog && !syncOptions.syncReblogs) return null
  const source = isReblog ? raw.reblog : raw
  if (!source || typeof source !== 'object') return null

  const replyId = source.in_reply_to_id || raw.in_reply_to_id || ''
  if (!syncOptions.syncReplies && replyId) return null

  if (!isPublicVisibility(raw.visibility) || !isPublicVisibility(source.visibility || raw.visibility)) {
    return null
  }

  const content = stripHtml(source.content || '')
  const tags = (source.tags || raw.tags || [])
    .map((t) => (typeof t === 'string' ? t : t?.name || ''))
    .filter(Boolean)
    .join(',')
  const accountUrl = owner.url || ''
  const username = owner.username || ''
  const statusUrl = raw.url || source.url || (accountUrl ? `${accountUrl}/${raw.id}` : '')
  const spoilerText = source.spoiler_text || raw.spoiler_text || ''
  const searchableText = [
    content,
    spoilerText,
    source.poll?.options?.map((opt) => opt?.title || '').join(' ') || '',
    (source.media_attachments || []).map((media) => media?.description || '').join(' '),
  ].filter(Boolean).join('\n')

  return {
    mastodon_id: String(raw.id),
    content,
    content_tokens: tokenizeForSearch(searchableText),
    tag_tokens: tokenizeForSearch(tags),
    raw_date: raw.created_at || source.created_at || new Date().toISOString(),
    in_reply_to_id: replyId ? String(replyId) : '',
    account_username: username,
    account_display_name: owner.display_name || username,
    account_avatar: owner.avatar || '',
    account_url: accountUrl,
    tags,
    status_url: statusUrl,
    visibility: 'public',
    language: source.language || raw.language || '',
    sensitive: (source.sensitive ?? raw.sensitive) ? 1 : 0,
    spoiler_text: spoilerText,
    edited_at: source.edited_at || raw.edited_at || '',
    has_media: Array.isArray(source.media_attachments) && source.media_attachments.length > 0 ? 1 : 0,
    has_poll: source.poll ? 1 : 0,
    has_embed: source.card ? 1 : 0,
  }
}

/**
 * Normalize a payload from the VPS sync script.
 */
export function normalizeSyncStatus(input) {
  if (!input || typeof input !== 'object') return null
  if (!input.mastodon_id) return null
  const content = typeof input.content === 'string' ? input.content : stripHtml(input.content || '')
  const tags = typeof input.tags === 'string'
    ? input.tags
    : Array.isArray(input.tags) ? input.tags.filter(Boolean).join(',') : ''
  const spoilerText = input.spoiler_text || ''
  return {
    mastodon_id: String(input.mastodon_id),
    content,
    content_tokens: tokenizeForSearch(`${content}\n${spoilerText}`),
    tag_tokens: tokenizeForSearch(tags),
    raw_date: input.raw_date || new Date().toISOString(),
    in_reply_to_id: input.in_reply_to_id ? String(input.in_reply_to_id) : '',
    account_username: input.account_username || '',
    account_display_name: input.account_display_name || input.account_username || '',
    account_avatar: input.account_avatar || '',
    account_url: input.account_url || '',
    tags,
    status_url: input.status_url || '',
    visibility: 'public',
    language: input.language || '',
    sensitive: input.sensitive ? 1 : 0,
    spoiler_text: spoilerText,
    edited_at: input.edited_at || '',
    has_media: input.has_media ? 1 : 0,
    has_poll: input.has_poll ? 1 : 0,
    has_embed: input.has_embed ? 1 : 0,
  }
}

export function insertStatement(db, row, syncRunId = '') {
  return db.prepare(
    `INSERT INTO statuses (
       mastodon_id, content, content_tokens, tag_tokens, raw_date, in_reply_to_id,
       account_username, account_display_name, account_avatar, account_url,
       tags, status_url, visibility, language, sensitive, spoiler_text,
       edited_at, has_media, has_poll, has_embed, sync_run_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(mastodon_id) DO NOTHING`,
  ).bind(
    row.mastodon_id, row.content, row.content_tokens || '', row.tag_tokens || '', row.raw_date, row.in_reply_to_id,
    row.account_username, row.account_display_name, row.account_avatar, row.account_url,
    row.tags, row.status_url, row.visibility, row.language, row.sensitive, row.spoiler_text,
    row.edited_at, row.has_media, row.has_poll, row.has_embed, syncRunId,
  )
}

export function upsertStatement(db, row, syncRunId = '') {
  return db.prepare(
    `INSERT INTO statuses (
       mastodon_id, content, content_tokens, tag_tokens, raw_date, in_reply_to_id,
       account_username, account_display_name, account_avatar, account_url,
       tags, status_url, visibility, language, sensitive, spoiler_text,
       edited_at, has_media, has_poll, has_embed, sync_run_id
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(mastodon_id) DO UPDATE SET
       content = excluded.content,
       content_tokens = excluded.content_tokens,
       tag_tokens = excluded.tag_tokens,
       raw_date = excluded.raw_date,
       in_reply_to_id = excluded.in_reply_to_id,
       account_username = excluded.account_username,
       account_display_name = excluded.account_display_name,
       account_avatar = excluded.account_avatar,
       account_url = excluded.account_url,
       tags = excluded.tags,
       status_url = excluded.status_url,
       visibility = excluded.visibility,
       language = excluded.language,
       sensitive = excluded.sensitive,
       spoiler_text = excluded.spoiler_text,
       edited_at = excluded.edited_at,
       has_media = excluded.has_media,
       has_poll = excluded.has_poll,
       has_embed = excluded.has_embed,
       sync_run_id = CASE WHEN excluded.sync_run_id != '' THEN excluded.sync_run_id ELSE statuses.sync_run_id END`,
  ).bind(
    row.mastodon_id, row.content, row.content_tokens || '', row.tag_tokens || '', row.raw_date, row.in_reply_to_id,
    row.account_username, row.account_display_name, row.account_avatar, row.account_url,
    row.tags, row.status_url, row.visibility, row.language, row.sensitive, row.spoiler_text,
    row.edited_at, row.has_media, row.has_poll, row.has_embed, syncRunId,
  )
}

export function toApiItem(row, env) {
  const acct = env.MASTODON_ACCOUNT || ''
  const inst = env.MASTODON_INSTANCE || ''
  const defaultAccountUrl = inst ? (acct ? `https://${inst}/@${acct}` : `https://${inst}`) : ''
  const defaultAvatarUrl = acct ? DEFAULT_AVATAR : ''
  const username = row.account_username || acct
  const accountUrl = row.account_url || defaultAccountUrl
  return {
    id: row.mastodon_id || String(row.id),
    content: row.content,
    date: formatDate(row.raw_date),
    rawDate: row.raw_date,
    tags: row.tags ? row.tags.split(',').filter(Boolean) : [],
    inReplyToId: row.in_reply_to_id || '',
    language: row.language || '',
    sensitive: Boolean(row.sensitive),
    spoilerText: row.spoiler_text || '',
    hasMedia: Boolean(row.has_media),
    account: {
      username,
      displayName: row.account_display_name || username,
      avatar: row.account_avatar || defaultAvatarUrl || '',
      url: accountUrl,
    },
    statusUrl: row.status_url || (row.mastodon_id && accountUrl ? `${accountUrl}/${row.mastodon_id}` : ''),
  }
}
