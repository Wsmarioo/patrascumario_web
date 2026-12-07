-- Forward migration for enrichment review queue, independent module flags, and enrichment progress.
-- Strictly additive: preserves all 0006_core.sql and 0007_automation_capabilities.sql guarantees.

CREATE TABLE IF NOT EXISTS enrichment_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  website_url TEXT NOT NULL DEFAULT '',
  final_url TEXT NOT NULL DEFAULT '',
  website_condition TEXT NOT NULL DEFAULT 'unknown',
  http_status INTEGER,
  discovered_method TEXT NOT NULL DEFAULT '',
  discovered_value TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  review_status TEXT NOT NULL DEFAULT 'pending'
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_enrichment_lead_contact
  ON enrichment_results (lead_id, discovered_method, discovered_value);
CREATE INDEX IF NOT EXISTS idx_enrichment_review_status
  ON enrichment_results (review_status, id DESC);
CREATE INDEX IF NOT EXISTS idx_enrichment_created_at
  ON enrichment_results (created_at);

INSERT OR IGNORE INTO automation_state (key, value, updated_at) VALUES
  ('discovery_enabled', 'false', '2026-12-07T00:00:00.000Z'),
  ('enrichment_enabled', 'false', '2026-12-07T00:00:00.000Z'),
  ('gmail_sync_enabled', 'false', '2026-12-07T00:00:00.000Z'),
  ('discovery_last_run_at', '', '2026-12-07T00:00:00.000Z'),
  ('discovery_last_status', 'idle', '2026-12-07T00:00:00.000Z'),
  ('enrichment_cursor_lead_id', '0', '2026-12-07T00:00:00.000Z'),
  ('enrichment_last_run_at', '', '2026-12-07T00:00:00.000Z'),
  ('enrichment_last_status', 'idle', '2026-12-07T00:00:00.000Z'),
  ('enrichment_daily_limit', '10', '2026-12-07T00:00:00.000Z');
