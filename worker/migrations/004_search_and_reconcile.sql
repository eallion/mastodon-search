ALTER TABLE statuses ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public';
ALTER TABLE statuses ADD COLUMN language TEXT NOT NULL DEFAULT '';
ALTER TABLE statuses ADD COLUMN sensitive INTEGER NOT NULL DEFAULT 0;
ALTER TABLE statuses ADD COLUMN spoiler_text TEXT NOT NULL DEFAULT '';
ALTER TABLE statuses ADD COLUMN edited_at TEXT NOT NULL DEFAULT '';
ALTER TABLE statuses ADD COLUMN has_media INTEGER NOT NULL DEFAULT 0;
ALTER TABLE statuses ADD COLUMN has_poll INTEGER NOT NULL DEFAULT 0;
ALTER TABLE statuses ADD COLUMN has_embed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE statuses ADD COLUMN sync_run_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_statuses_feed ON statuses(raw_date DESC, id DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS statuses_fts USING fts5(
  content,
  tags,
  content='statuses',
  content_rowid='id',
  tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS statuses_ai AFTER INSERT ON statuses BEGIN
  INSERT INTO statuses_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
END;

CREATE TRIGGER IF NOT EXISTS statuses_ad AFTER DELETE ON statuses BEGIN
  INSERT INTO statuses_fts(statuses_fts, rowid, content, tags) VALUES ('delete', old.id, old.content, old.tags);
END;

CREATE TRIGGER IF NOT EXISTS statuses_au
AFTER UPDATE OF content, tags ON statuses
WHEN old.content IS NOT new.content OR old.tags IS NOT new.tags
BEGIN
  INSERT INTO statuses_fts(statuses_fts, rowid, content, tags) VALUES ('delete', old.id, old.content, old.tags);
  INSERT INTO statuses_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
END;

INSERT INTO statuses_fts(statuses_fts) VALUES ('rebuild');
