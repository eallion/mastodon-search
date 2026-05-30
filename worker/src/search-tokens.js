/**
 * Build a character-level token stream for CJK/short-query FTS5 indexing.
 * Every Unicode letter/number becomes one token separated by spaces, so FTS5
 * phrase queries can match any contiguous substring (including 1-2 CJK chars).
 */
export function tokenizeForSearch(text) {
  if (!text) return ''
  const chars = String(text).toLowerCase().match(/[\p{L}\p{N}]/gu)
  return chars ? chars.join(' ') : ''
}
