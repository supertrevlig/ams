-- Stage 1: ingest. Prefix: ingest_.

CREATE TABLE stage_runs (
  stage VARCHAR NOT NULL,
  run_date DATE NOT NULL,
  status VARCHAR NOT NULL,
  records_raw INTEGER,
  inserted INTEGER,
  updated INTEGER,
  deleted INTEGER,
  duration_ms BIGINT,
  error VARCHAR,
  started_at TIMESTAMP NOT NULL,
  finished_at TIMESTAMP,
  PRIMARY KEY (stage, run_date, started_at)
);

-- Current state: one row per ad id, flattened from the archive record.
CREATE TABLE ingest_ads (
  id VARCHAR PRIMARY KEY,
  headline VARCHAR,
  employer_name VARCHAR,
  employer_url VARCHAR,
  url VARCHAR,
  identifier VARCHAR,
  employment_type VARCHAR,
  date_posted DATE,
  valid_through DATE,
  application_deadline TIMESTAMP,
  published_at TIMESTAMP,
  first_seen TIMESTAMP,
  detected_language VARCHAR,
  is_valid BOOLEAN,
  ssyk_lvl4 VARCHAR,
  occupation JSON,
  brief_description VARCHAR,
  source_links STRUCT(displayName VARCHAR, link VARCHAR)[],
  workplace_addresses STRUCT(municipality VARCHAR, region VARCHAR, country VARCHAR)[],
  text_enrichments_results JSON,
  source_hash VARCHAR,
  canonical_hash VARCHAR NOT NULL,
  first_seen_snapshot DATE NOT NULL,
  last_seen_snapshot DATE NOT NULL
);

-- Append-only log of state transitions. `deleted` is the only record of an ad expiring.
CREATE TABLE ingest_ad_events (
  snapshot_date DATE NOT NULL,
  id VARCHAR NOT NULL,
  event VARCHAR NOT NULL CHECK (event IN ('inserted', 'updated', 'deleted')),
  hash_before VARCHAR,
  hash_after VARCHAR
);

CREATE VIEW ads AS SELECT * FROM ingest_ads;

CREATE VIEW ad_events AS SELECT * FROM ingest_ad_events;

-- Lossless at rest, changeable at query time. Dedupe key is crude until stage 2 exists.
CREATE VIEW jobs_deduped AS
SELECT *
FROM ads
QUALIFY row_number() OVER (
  PARTITION BY lower(trim(headline)), lower(trim(employer_name))
  ORDER BY first_seen
) = 1;
