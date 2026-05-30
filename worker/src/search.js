import { tokenizeForSearch } from './search-tokens.js'
import { base64UrlDecode, base64UrlEncode, escapeLike } from './utils.js'

const SELECT_COLUMNS = `s.id, s.mastodon_id, s.content, s.raw_date, s.in_reply_to_id,
  s.account_username, s.account_display_name, s.account_avatar, s.account_url,
  s.tags, s.status_url, s.visibility, s.language, s.sensitive, s.spoiler_text,
  s.edited_at, s.has_media, s.has_poll, s.has_embed`

function isDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`))
}

function tokenizeQuery(input) {
  const tokens = []
  let buf = ''
  let inQuote = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '"') {
      inQuote = !inQuote
      continue
    }
    if (!inQuote && /\s/.test(ch)) {
      if (buf) tokens.push(buf)
      buf = ''
      continue
    }
    buf += ch
  }
  if (buf) tokens.push(buf)
  return tokens
}

export function parseQuery(raw) {
  const positive = []
  const shortTerms = []
  const negative = []
  const conditions = []
  const params = []
  const tags = []

  const addLike = (term, negate = false) => {
    const pattern = `%${escapeLike(term)}%`
    const clause = `(s.content LIKE ? ESCAPE '\\' OR s.tags LIKE ? ESCAPE '\\')`
    conditions.push(negate ? `NOT ${clause}` : clause)
    params.push(pattern, pattern)
  }

  const tokens = tokenizeQuery((raw || '').trim())
  for (const rawToken of tokens) {
    let token = rawToken
    let negate = false
    if (token.startsWith('-') && token.length > 1) {
      negate = true
      token = token.slice(1)
    } else if (token.startsWith('+') && token.length > 1) {
      token = token.slice(1)
    }

    if (token.startsWith('#') && token.length > 1) {
      const tag = token.slice(1)
      const pattern = `%,${escapeLike(tag.toLowerCase())},%`
      const clause = `lower(',' || s.tags || ',') LIKE ? ESCAPE '\\'`
      conditions.push(negate ? `NOT ${clause}` : clause)
      params.push(pattern)
      tags.push(tag)
      continue
    }

    const colon = token.indexOf(':')
    if (colon > 0) {
      const prefix = token.slice(0, colon).toLowerCase()
      const value = token.slice(colon + 1)
      if (prefix === 'before' && isDate(value)) {
        const op = negate ? '>=' : '<'
        conditions.push(`s.raw_date ${op} ?`)
        params.push(`${value}T00:00:00.000Z`)
        continue
      }
      if (prefix === 'after' && isDate(value)) {
        const op = negate ? '<' : '>='
        conditions.push(`s.raw_date ${op} ?`)
        params.push(`${value}T00:00:00.000Z`)
        continue
      }
      if (prefix === 'during' && isDate(value)) {
        const start = new Date(`${value}T00:00:00.000Z`)
        const end = new Date(start.getTime() + 24 * 60 * 60 * 1000)
        const clause = `(s.raw_date >= ? AND s.raw_date < ?)`
        conditions.push(negate ? `NOT ${clause}` : clause)
        params.push(start.toISOString(), end.toISOString())
        continue
      }
      if (prefix === 'is' && (value === 'reply' || value === 'sensitive')) {
        const clause = value === 'reply' ? `s.in_reply_to_id != ''` : `s.sensitive = 1`
        conditions.push(negate ? `NOT (${clause})` : clause)
        continue
      }
      if (prefix === 'has' && (value === 'media' || value === 'poll' || value === 'embed')) {
        const column = value === 'media' ? 's.has_media' : value === 'poll' ? 's.has_poll' : 's.has_embed'
        const clause = `${column} = 1`
        conditions.push(negate ? `NOT (${clause})` : clause)
        continue
      }
      if (prefix === 'language' && value) {
        const clause = `lower(s.language) = ?`
        conditions.push(negate ? `NOT (${clause})` : clause)
        params.push(value.toLowerCase())
        continue
      }
      if (prefix === 'from' && value) {
        let username = value.toLowerCase().replace(/^@/, '')
        const at = username.indexOf('@')
        if (at > 0) username = username.slice(0, at)
        const clause = `lower(s.account_username) = ?`
        conditions.push(negate ? `NOT (${clause})` : clause)
        params.push(username)
        continue
      }
      if (prefix === 'in') {
        // This archive only indexes public statuses; in:public is a no-op.
        continue
      }
    }

    if (!token) continue
    if (negate) {
      negative.push(token)
      addLike(token, true)
    } else if ([...token].length >= 3) {
      positive.push(token)
    } else {
      shortTerms.push(token)
    }
  }

  return { positive, shortTerms, negative, conditions, params, tags }
}

export function encodeCursor(row) {
  return base64UrlEncode(JSON.stringify({ d: row.raw_date, i: row.id }))
}

export function decodeCursor(value) {
  if (!value) return null
  try {
    const data = JSON.parse(new TextDecoder().decode(base64UrlDecode(value)))
    if (!data || typeof data.d !== 'string' || !Number.isInteger(data.i)) return null
    return { d: data.d, i: data.i }
  } catch {
    return null
  }
}

function buildFtsExpression(terms) {
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(' AND ')
}

function appendLikeConditions(terms, conditions, params) {
  for (const term of terms) {
    const pattern = `%${escapeLike(term)}%`
    conditions.push(`(s.content LIKE ? ESCAPE '\\' OR s.tags LIKE ? ESCAPE '\\')`)
    params.push(pattern, pattern)
  }
}

function buildTokenExpression(terms) {
  const tokenTerms = terms.map((term) => tokenizeForSearch(term)).filter(Boolean)
  if (tokenTerms.length !== terms.length || tokenTerms.length === 0) return ''
  return tokenTerms.map((term) => `"${term}"`).join(' AND ')
}

function buildQuery({ parsed, cursor, limit, useFts, forceLike = false }) {
  const conditions = [...parsed.conditions]
  const params = [...parsed.params]
  let from = 'FROM statuses s'
  let ftsUsed = false

  if (forceLike) {
    appendLikeConditions([...parsed.positive, ...parsed.shortTerms], conditions, params)
  } else if (useFts) {
    from = 'FROM statuses s JOIN statuses_fts ON statuses_fts.rowid = s.id'
    conditions.unshift('statuses_fts MATCH ?')
    params.unshift(buildFtsExpression(parsed.positive))
    ftsUsed = true
    if (parsed.shortTerms.length) appendLikeConditions(parsed.shortTerms, conditions, params)
  } else if (parsed.shortTerms.length > 0) {
    const tokenExpression = buildTokenExpression(parsed.shortTerms)
    if (tokenExpression) {
      from = 'FROM statuses s JOIN statuses_tokens_fts ON statuses_tokens_fts.rowid = s.id'
      conditions.unshift('statuses_tokens_fts MATCH ?')
      params.unshift(tokenExpression)
      ftsUsed = true
    } else {
      appendLikeConditions(parsed.shortTerms, conditions, params)
    }
  }

  if (cursor) {
    conditions.push('(s.raw_date < ? OR (s.raw_date = ? AND s.id < ?))')
    params.push(cursor.d, cursor.d, cursor.i)
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  return {
    from,
    where,
    params,
    ftsUsed,
    countSql: `SELECT COUNT(*) AS total ${from} ${where}`,
    rowsSql: `SELECT ${SELECT_COLUMNS} ${from} ${where} ORDER BY s.raw_date DESC, s.id DESC LIMIT ?`,
  }
}

async function runQuery(db, parsed, cursor, limit, forceLike = false) {
  const shouldUseFts = !forceLike && parsed.positive.length > 0
  const query = buildQuery({ parsed, cursor, limit, useFts: shouldUseFts, forceLike })

  const statements = [
    db.prepare(query.rowsSql).bind(...query.params, limit + 1),
  ]
  if (!cursor) {
    statements.push(db.prepare(query.countSql).bind(...query.params))
  }
  const results = await db.batch(statements)
  const rawRows = results[0]?.results || []
  const hasMore = rawRows.length > limit
  const rows = hasMore ? rawRows.slice(0, limit) : rawRows
  const total = !cursor ? Number(results[1]?.results?.[0]?.total || 0) : null
  return { rows, hasMore, total, nextCursor: hasMore && rows.length ? encodeCursor(rows[rows.length - 1]) : null }
}

export async function searchStatuses(db, rawQuery, options = {}) {
  const limit = Math.min(Math.max(Number.isFinite(options.limit) ? options.limit : 20, 1), 100)
  const cursor = options.cursor ? decodeCursor(options.cursor) : null
  if (options.cursor && !cursor) {
    const err = new Error('Invalid cursor')
    err.status = 400
    throw err
  }
  const normalized = (rawQuery || '').trim()
  const parsed = parseQuery(normalized)

  // Empty query or filter-only queries use the plain statuses table.
  try {
    const result = await runQuery(db, parsed, cursor, limit, false)
    return { ...result, query: normalized }
  } catch (err) {
    // FTS query syntax edge cases fall back to LIKE to keep search available.
    if (parsed.positive.length > 0 || parsed.shortTerms.length > 0) {
      const result = await runQuery(db, parsed, cursor, limit, true)
      return { ...result, query: normalized }
    }
    throw err
  }
}

export function buildEmptySearchResult(rawQuery) {
  return { rows: [], hasMore: false, total: 0, nextCursor: null, query: (rawQuery || '').trim() }
}
