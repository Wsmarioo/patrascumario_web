-- H5, H6, H7, M1, H4: Lead versioning, historical CSV fields, verification, DB dedupe constraints
ALTER TABLE leads ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE leads ADD COLUMN verified_at TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN source_lead_id TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN source_date_added TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN demo_url TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN quote_amount TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN legacy_status TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN listed_url TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN maps_url TEXT NOT NULL DEFAULT '';
ALTER TABLE leads ADD COLUMN last_automation_at TEXT NOT NULL DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_source_lead_id
  ON leads (source_lead_id) WHERE source_lead_id != '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_identity
  ON leads (normalized_key, contact_method, contact_value);

-- H3: Notification attempt lease for atomic reservation and crash recovery
ALTER TABLE notifications ADD COLUMN lease_token TEXT NOT NULL DEFAULT '';
ALTER TABLE notifications ADD COLUMN lease_expires_at TEXT NOT NULL DEFAULT '';

-- H4: Atomic automation lock and UTC daily quota accounting
CREATE TABLE IF NOT EXISTS automation_locks (
  name TEXT PRIMARY KEY,
  lease_token TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_quotas (
  day_utc TEXT PRIMARY KEY,
  used INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL DEFAULT 10
);

-- M3, M4: Separate owner notification policy and keep modes accurate
INSERT OR IGNORE INTO automation_state (key, value, updated_at)
  VALUES ('owner_notifications_enabled', 'true', '2026-12-07T00:00:00.000Z');

UPDATE automation_state
  SET value = 'dry_run'
  WHERE key = 'mode' AND value NOT IN ('paused', 'dry_run');
