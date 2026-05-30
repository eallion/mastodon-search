ALTER TABLE statuses ADD COLUMN content_tokens TEXT NOT NULL DEFAULT '';
ALTER TABLE statuses ADD COLUMN tag_tokens TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS _search_token_content (id INTEGER PRIMARY KEY, tokens TEXT NOT NULL DEFAULT '');
DELETE FROM _search_token_content;
WITH RECURSIVE split(id, rest, acc) AS (
  SELECT id, content, '' FROM statuses WHERE content <> ''
  UNION ALL
  SELECT id, substr(rest, 2), acc || substr(rest, 1, 1) || ' ' FROM split WHERE rest <> ''
)
INSERT INTO _search_token_content (id, tokens)
SELECT id, acc FROM split WHERE rest = '';
UPDATE statuses SET content_tokens = COALESCE((SELECT tokens FROM _search_token_content WHERE _search_token_content.id = statuses.id), '');
DROP TABLE _search_token_content;

CREATE TABLE IF NOT EXISTS _search_token_tags (id INTEGER PRIMARY KEY, tokens TEXT NOT NULL DEFAULT '');
DELETE FROM _search_token_tags;
WITH RECURSIVE split(id, rest, acc) AS (
  SELECT id, tags, '' FROM statuses WHERE tags <> ''
  UNION ALL
  SELECT id, substr(rest, 2), acc || substr(rest, 1, 1) || ' ' FROM split WHERE rest <> ''
)
INSERT INTO _search_token_tags (id, tokens)
SELECT id, acc FROM split WHERE rest = '';
UPDATE statuses SET tag_tokens = COALESCE((SELECT tokens FROM _search_token_tags WHERE _search_token_tags.id = statuses.id), '');
DROP TABLE _search_token_tags;

CREATE VIRTUAL TABLE IF NOT EXISTS statuses_tokens_fts USING fts5(
  content_tokens,
  tag_tokens,
  content='statuses',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS statuses_tokens_ai AFTER INSERT ON statuses BEGIN
  INSERT INTO statuses_tokens_fts(rowid, content_tokens, tag_tokens)
  VALUES (new.id, new.content_tokens, new.tag_tokens);
END;

CREATE TRIGGER IF NOT EXISTS statuses_tokens_ad AFTER DELETE ON statuses BEGIN
  INSERT INTO statuses_tokens_fts(statuses_tokens_fts, rowid, content_tokens, tag_tokens)
  VALUES ('delete', old.id, old.content_tokens, old.tag_tokens);
END;

CREATE TRIGGER IF NOT EXISTS statuses_tokens_au
AFTER UPDATE OF content_tokens, tag_tokens ON statuses
WHEN old.content_tokens IS NOT new.content_tokens OR old.tag_tokens IS NOT new.tag_tokens
BEGIN
  INSERT INTO statuses_tokens_fts(statuses_tokens_fts, rowid, content_tokens, tag_tokens)
  VALUES ('delete', old.id, old.content_tokens, old.tag_tokens);
  INSERT INTO statuses_tokens_fts(rowid, content_tokens, tag_tokens)
  VALUES (new.id, new.content_tokens, new.tag_tokens);
END;

INSERT INTO statuses_tokens_fts(statuses_tokens_fts) VALUES ('rebuild');
