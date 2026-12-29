CREATE TABLE watchlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market TEXT,
  symbol TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  group_key TEXT NOT NULL DEFAULT 'satellite',
  target_pct REAL,
  amount REAL,
  why_buy TEXT NOT NULL DEFAULT '',
  buy_condition TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
