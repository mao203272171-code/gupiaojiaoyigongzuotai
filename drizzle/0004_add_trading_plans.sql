CREATE TABLE plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  max_amount REAL,
  max_shares REAL,
  max_pct REAL,
  total_capital REAL,
  stop_price REAL,
  max_loss_amount REAL,
  max_loss_pct REAL,
  stop_note TEXT NOT NULL DEFAULT '',
  logic TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  take_profits TEXT NOT NULL DEFAULT '[]',
  add_steps TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX plans_market_symbol_idx ON plans (market, symbol);
