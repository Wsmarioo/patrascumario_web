CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  business_name TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  city TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  niche TEXT NOT NULL DEFAULT 'other',
  website_url TEXT NOT NULL DEFAULT '',
  website_condition TEXT NOT NULL DEFAULT 'unknown',
  contact_method TEXT NOT NULL DEFAULT 'Email',
  contact_value TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual',
  source_url TEXT NOT NULL DEFAULT '',
  rating REAL,
  reviews_count INTEGER,
  qualification_score INTEGER NOT NULL DEFAULT 0,
  qualification_reasons TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'Discovered',
  outreach_eligible INTEGER NOT NULL DEFAULT 0,
  eligibility_basis TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  inquiry_id INTEGER REFERENCES inquiries(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_leads_status ON leads (status);
CREATE INDEX IF NOT EXISTS idx_leads_norm_key ON leads (normalized_key);
CREATE INDEX IF NOT EXISTS idx_leads_contact ON leads (contact_method, contact_value);

CREATE TABLE IF NOT EXISTS suppressions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  channel TEXT NOT NULL,
  normalized_value TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'opt_out',
  notes TEXT NOT NULL DEFAULT '',
  UNIQUE(channel, normalized_value)
);
