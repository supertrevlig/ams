-- Stage 2: full text. Prefix: fulltext_.

-- One row per ad: where its full text lives. Rebuilt when the ad's tracked
-- content changes.
CREATE TABLE fulltext_targets (
  ad_id VARCHAR PRIMARY KEY,
  doc_key VARCHAR NOT NULL,
  kind VARCHAR NOT NULL CHECK (kind IN ('platsbanken', 'external')),
  target_url VARCHAR NOT NULL,
  source_canonical_hash VARCHAR NOT NULL,
  resolved_at TIMESTAMP NOT NULL
);

-- Latest resolved document per key. Mirrored ads share one row.
CREATE TABLE fulltext_documents (
  doc_key VARCHAR PRIMARY KEY,
  kind VARCHAR NOT NULL CHECK (kind IN ('platsbanken', 'external')),
  source_url VARCHAR NOT NULL,
  status VARCHAR NOT NULL CHECK (
    status IN ('ok', 'removed', 'blocked', 'http_error', 'empty', 'parse_error', 'unsupported')
  ),
  http_status INTEGER,
  fetched_at TIMESTAMP NOT NULL,
  content_hash VARCHAR,
  text VARCHAR,
  text_html VARCHAR,
  lang VARCHAR,
  headline VARCHAR,
  employer_name VARCHAR,
  application_url VARCHAR,
  document_json JSON,
  bytes BIGINT,
  duration_ms BIGINT,
  error VARCHAR
);

-- Append-only attempt log. Kept forever.
CREATE TABLE fulltext_fetches (
  doc_key VARCHAR NOT NULL,
  attempted_at TIMESTAMP NOT NULL,
  status VARCHAR NOT NULL,
  http_status INTEGER,
  duration_ms BIGINT,
  error VARCHAR,
  PRIMARY KEY (doc_key, attempted_at)
);

-- robots.txt cache, refreshed per run.
CREATE TABLE fulltext_robots (
  host VARCHAR PRIMARY KEY,
  body VARCHAR NOT NULL,
  fetched_at TIMESTAMP NOT NULL
);

-- Every live ad appears once. status IS NULL means no document fetched yet.
CREATE VIEW ad_documents AS
SELECT
  a.id AS ad_id,
  t.doc_key,
  coalesce(t.kind, 'none') AS kind,
  t.target_url,
  d.source_url,
  d.status,
  d.http_status,
  d.lang,
  d.headline,
  d.employer_name,
  d.application_url,
  d.text,
  d.text_html,
  d.content_hash,
  d.fetched_at,
  d.error
FROM ads a
LEFT JOIN fulltext_targets t ON t.ad_id = a.id
LEFT JOIN fulltext_documents d ON d.doc_key = t.doc_key;
