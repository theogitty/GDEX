CREATE TABLE IF NOT EXISTS aggregate_reports (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT
);
INSERT OR IGNORE INTO aggregate_reports (id, total) VALUES (1, 0);

CREATE TABLE IF NOT EXISTS report_status (
  status TEXT PRIMARY KEY CHECK (status IN ('PASS', 'REVIEW', 'BLOCKED')),
  reports INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS object_buckets (
  bucket TEXT PRIMARY KEY CHECK (bucket IN ('under_10k', '10k_50k', '50k_100k', '100k_plus')),
  reports INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS issue_totals (
  code TEXT PRIMARY KEY,
  severity TEXT NOT NULL CHECK (severity IN ('error', 'warning', 'note')),
  occurrences INTEGER NOT NULL DEFAULT 0,
  last_seen TEXT NOT NULL
);
