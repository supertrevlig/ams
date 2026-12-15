-- Stage 3: occupations. Prefix: occupations_.

-- Key/value snapshot metadata: taxonomy fetch time, source, counts, model.
CREATE TABLE occupations_meta (
  key VARCHAR PRIMARY KEY,
  value VARCHAR NOT NULL
);

-- JobTech Taxonomy occupation-name concepts, active and deprecated.
CREATE TABLE occupations_concepts (
  concept_id VARCHAR PRIMARY KEY,
  preferred_label VARCHAR NOT NULL,
  definition VARCHAR,
  deprecated BOOLEAN NOT NULL,
  replaced_by VARCHAR,
  ssyk_lvl4 VARCHAR,
  ssyk_label VARCHAR,
  isco_lvl4 VARCHAR,
  isco_label VARCHAR,
  occupation_field VARCHAR,
  occupation_field_id VARCHAR
);

-- Every label an occupation can appear under: preferred, alternative,
-- linked job titles and keywords.
CREATE TABLE occupations_terms (
  concept_id VARCHAR NOT NULL,
  term VARCHAR NOT NULL,
  kind VARCHAR NOT NULL CHECK (kind IN ('preferred', 'alternative', 'job_title', 'keyword')),
  normalized VARCHAR NOT NULL
);

-- Forward relations from deprecated or ambiguous concepts.
CREATE TABLE occupations_relations (
  from_id VARCHAR NOT NULL,
  relation VARCHAR NOT NULL CHECK (relation IN ('substituted_by', 'related')),
  to_id VARCHAR NOT NULL
);

-- One assignment per ad. Rewritten when the ad's tracked content or the
-- taxonomy changes.
CREATE TABLE occupations_assignments (
  ad_id VARCHAR PRIMARY KEY,
  source_concept_id VARCHAR,
  concept_id VARCHAR,
  method VARCHAR NOT NULL CHECK (
    method IN ('source', 'source_remapped', 'label', 'embedding', 'unresolved')
  ),
  confidence DOUBLE,
  flags VARCHAR[] NOT NULL,
  source_hash VARCHAR NOT NULL,
  assigned_at TIMESTAMP NOT NULL
);

-- Ad vectors for residual classification and later search.
CREATE TABLE occupations_embeddings (
  ad_id VARCHAR PRIMARY KEY,
  model VARCHAR NOT NULL,
  text_hash VARCHAR NOT NULL,
  vector FLOAT[1024] NOT NULL,
  created_at TIMESTAMP NOT NULL
);

-- Concept vectors for zero-shot assignment and similarity checks.
CREATE TABLE occupations_concept_embeddings (
  concept_id VARCHAR PRIMARY KEY,
  model VARCHAR NOT NULL,
  vector FLOAT[1024] NOT NULL,
  created_at TIMESTAMP NOT NULL
);

CREATE VIEW occupation_concepts AS SELECT * FROM occupations_concepts;

CREATE VIEW occupation_terms AS SELECT * FROM occupations_terms;

-- One row per live ad; concept_id IS NULL means unresolved.
CREATE VIEW ad_occupations AS
SELECT
  a.id AS ad_id,
  g.source_concept_id,
  g.concept_id,
  c.preferred_label AS occupation_name,
  c.ssyk_lvl4,
  c.ssyk_label,
  c.isco_lvl4,
  c.isco_label,
  c.occupation_field,
  g.method,
  g.confidence,
  g.flags,
  g.assigned_at
FROM ads a
LEFT JOIN occupations_assignments g ON g.ad_id = a.id
LEFT JOIN occupations_concepts c ON c.concept_id = g.concept_id;

CREATE VIEW ad_embeddings AS
SELECT ad_id, model, text_hash, vector, created_at FROM occupations_embeddings;
