ALTER TABLE plans ADD COLUMN alert_enabled INTEGER NOT NULL DEFAULT 1;
--> statement-breakpoint
ALTER TABLE plans ADD COLUMN stop_alerted_at TEXT;
--> statement-breakpoint
ALTER TABLE plans ADD COLUMN stop_alert_fail_count INTEGER NOT NULL DEFAULT 0;
