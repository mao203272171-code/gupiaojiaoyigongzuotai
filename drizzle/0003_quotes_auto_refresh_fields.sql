ALTER TABLE quotes ADD COLUMN change_pct REAL;
--> statement-breakpoint
ALTER TABLE quotes ADD COLUMN source TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE quotes ADD COLUMN is_manual INTEGER NOT NULL DEFAULT 0;
