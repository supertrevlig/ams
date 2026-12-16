-- Stage 5: requirements and skills extraction. Stage-owned tables use the
-- requirements_ prefix; downstream reads the published views only.

CREATE TABLE requirements_extractions (
  ad_id VARCHAR PRIMARY KEY,
  source_hash VARCHAR NOT NULL,
  extractor_version VARCHAR NOT NULL,
  requirements_stated BOOLEAN NOT NULL,
  entry_level BOOLEAN NOT NULL,
  entry_level_confidence DOUBLE NOT NULL,
  experience_required BOOLEAN,
  experience_min_years INTEGER,
  experience_max_years INTEGER,
  education_level VARCHAR,
  education_required BOOLEAN,
  license_required BOOLEAN,
  license_codes VARCHAR[],
  languages JSON,
  certifications VARCHAR[],
  required_items JSON,
  preferred_items JSON,
  evidence JSON,
  method VARCHAR NOT NULL,
  confidence DOUBLE,
  flags VARCHAR[] NOT NULL,
  extracted_at TIMESTAMP NOT NULL
);

CREATE TABLE requirements_skill_concepts (
  concept_id VARCHAR PRIMARY KEY,
  preferred_label VARCHAR NOT NULL,
  definition VARCHAR,
  deprecated BOOLEAN NOT NULL,
  replaced_by VARCHAR
);

CREATE TABLE requirements_skill_terms (
  concept_id VARCHAR NOT NULL,
  term VARCHAR NOT NULL,
  kind VARCHAR NOT NULL,
  normalized VARCHAR NOT NULL,
  PRIMARY KEY (concept_id, term, kind)
);

CREATE TABLE requirements_skills (
  ad_id VARCHAR NOT NULL,
  skill_id VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  confidence DOUBLE NOT NULL,
  source VARCHAR NOT NULL,
  evidence JSON,
  source_hash VARCHAR NOT NULL,
  extractor_version VARCHAR NOT NULL,
  extracted_at TIMESTAMP NOT NULL,
  PRIMARY KEY (ad_id, skill_id)
);

CREATE TABLE requirements_meta (
  key VARCHAR PRIMARY KEY,
  value VARCHAR NOT NULL
);

CREATE VIEW ad_requirements AS
SELECT
  ad_id,
  requirements_stated,
  entry_level,
  entry_level_confidence,
  experience_required,
  experience_min_years,
  experience_max_years,
  education_level,
  education_required,
  license_required,
  license_codes,
  languages,
  certifications,
  required_items,
  preferred_items,
  evidence,
  method,
  confidence,
  flags,
  extracted_at
FROM requirements_extractions;

CREATE VIEW skill_concepts AS
SELECT concept_id, preferred_label, definition, deprecated, replaced_by
FROM requirements_skill_concepts;

CREATE VIEW skill_terms AS
SELECT concept_id, term, kind, normalized
FROM requirements_skill_terms;

CREATE VIEW ad_skills AS
SELECT
  s.ad_id,
  s.skill_id,
  c.preferred_label AS skill_label,
  s.status,
  s.confidence,
  s.source,
  s.evidence,
  s.extracted_at
FROM requirements_skills s
JOIN requirements_skill_concepts c ON c.concept_id = s.skill_id;
