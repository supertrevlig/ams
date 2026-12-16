-- Per-ad marker for skill extraction. An ad may legitimately have zero
-- skill rows, so the stage needs a state row to distinguish "extracted, no
-- matches" from "not extracted yet" and to track the catalog hash.
CREATE TABLE requirements_skill_state (
  ad_id VARCHAR PRIMARY KEY,
  source_hash VARCHAR NOT NULL,
  extractor_version VARCHAR NOT NULL,
  catalog_hash VARCHAR NOT NULL,
  extracted_at TIMESTAMP NOT NULL
);
