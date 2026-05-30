CREATE TABLE IF NOT EXISTS statuses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mastodon_id TEXT UNIQUE NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  raw_date TEXT NOT NULL,
  account_username TEXT NOT NULL DEFAULT '',
  account_display_name TEXT NOT NULL DEFAULT '',
  account_avatar TEXT NOT NULL DEFAULT '',
  account_url TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  status_url TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_mastodon_id ON statuses(mastodon_id);
CREATE INDEX IF NOT EXISTS idx_raw_date ON statuses(raw_date DESC);
CREATE INDEX IF NOT EXISTS idx_account ON statuses(account_username);
