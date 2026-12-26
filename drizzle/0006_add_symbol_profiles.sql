CREATE TABLE symbol_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  market TEXT NOT NULL,
  symbol TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  category TEXT,
  what_buy TEXT NOT NULL DEFAULT '',
  why_buy TEXT NOT NULL DEFAULT '',
  how_earn TEXT NOT NULL DEFAULT '',
  growth_speed TEXT,
  growth_note TEXT NOT NULL DEFAULT '',
  understand_level TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX symbol_profiles_market_symbol_idx ON symbol_profiles (market, symbol);
