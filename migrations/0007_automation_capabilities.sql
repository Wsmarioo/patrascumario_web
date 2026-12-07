-- Forward migration for communications, lead discovery provenance, and bounded AI usage tracking.
-- Strictly additive: preserves all existing CRM, suppression, reservation, and notification invariants.

CREATE TABLE IF NOT EXISTS mailbox_sync_state (
  mailbox_id TEXT PRIMARY KEY,
  history_cursor TEXT NOT NULL DEFAULT '',
  pending_page_token TEXT NOT NULL DEFAULT '',
  sync_status TEXT NOT NULL DEFAULT 'idle',
  lease_token TEXT NOT NULL DEFAULT '',
  lease_expires_at TEXT NOT NULL DEFAULT '',
  last_sync_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  task_type TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  target_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  error_code TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_created ON ai_usage_logs (created_at, status);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'gmail',
  provider_message_id TEXT NOT NULL DEFAULT '',
  provider_thread_id TEXT NOT NULL DEFAULT '',
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  direction TEXT NOT NULL,
  sender TEXT NOT NULL DEFAULT '',
  recipient TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body_excerpt TEXT NOT NULL DEFAULT '',
  received_at TEXT NOT NULL DEFAULT '',
  match_status TEXT NOT NULL DEFAULT 'unmatched',
  classification TEXT NOT NULL DEFAULT '',
  classification_confidence REAL,
  classification_source TEXT NOT NULL DEFAULT '',
  draft_status TEXT NOT NULL DEFAULT '',
  ai_run_id INTEGER REFERENCES ai_usage_logs(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_provider_id
  ON messages (provider, provider_message_id)
  WHERE provider_message_id != '';
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages (provider_thread_id);
CREATE INDEX IF NOT EXISTS idx_messages_lead ON messages (lead_id, created_at);

CREATE TABLE IF NOT EXISTS discovery_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  source_name TEXT NOT NULL,
  query_params TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'completed',
  fetched_count INTEGER NOT NULL DEFAULT 0,
  qualified_count INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  excluded_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS discovery_provenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  lead_id INTEGER REFERENCES leads(id) ON DELETE CASCADE,
  run_id INTEGER REFERENCES discovery_runs(id) ON DELETE SET NULL,
  source_name TEXT NOT NULL,
  source_record_id TEXT NOT NULL DEFAULT '',
  evidence_url TEXT NOT NULL DEFAULT '',
  permitted_use TEXT NOT NULL DEFAULT 'manual_review',
  retrieved_at TEXT NOT NULL,
  raw_hash TEXT NOT NULL DEFAULT ''
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_discovery_source_record
  ON discovery_provenance (source_name, source_record_id)
  WHERE source_record_id != '';
CREATE INDEX IF NOT EXISTS idx_discovery_lead ON discovery_provenance (lead_id);

INSERT OR IGNORE INTO automation_state (key, value, updated_at) VALUES
  ('ai_enabled', 'false', '2026-12-07T00:00:00.000Z'),
  ('ai_model_id', 'gemini-2.5-flash', '2026-12-07T00:00:00.000Z'),
  ('ai_monthly_budget_usd', '5.00', '2026-12-07T00:00:00.000Z');
