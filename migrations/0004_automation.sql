CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  channel TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications (status, attempts);

CREATE TABLE IF NOT EXISTS automation_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO automation_state (key, value, updated_at) VALUES
  ('mode', 'dry_run', '2026-12-07T00:00:00.000Z'),
  ('daily_cap', '10', '2026-12-07T00:00:00.000Z'),
  ('daily_used', '0', '2026-12-07T00:00:00.000Z'),
  ('daily_window', '', '2026-12-07T00:00:00.000Z'),
  ('last_run_at', '', '2026-12-07T00:00:00.000Z'),
  ('last_run_status', 'idle', '2026-12-07T00:00:00.000Z');

CREATE TABLE IF NOT EXISTS automation_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  action_type TEXT NOT NULL,
  target_ref TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT ''
);
