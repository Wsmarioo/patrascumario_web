CREATE TABLE inquiries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  region TEXT NOT NULL,
  country TEXT,
  business_name TEXT NOT NULL,
  listing_url TEXT NOT NULL,
  contact_method TEXT NOT NULL,
  contact_value TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'New',
  admin_notes TEXT DEFAULT ''
);
