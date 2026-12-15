-- Model-agnostic embedding columns. The fixed FLOAT[1024] forced one model;
-- variable lists allow switching models without another schema change.
DROP VIEW ad_embeddings;

DROP TABLE occupations_embeddings;

DROP TABLE occupations_concept_embeddings;

CREATE TABLE occupations_embeddings (
  ad_id VARCHAR PRIMARY KEY,
  model VARCHAR NOT NULL,
  text_hash VARCHAR NOT NULL,
  vector FLOAT[] NOT NULL,
  created_at TIMESTAMP NOT NULL
);

CREATE TABLE occupations_concept_embeddings (
  concept_id VARCHAR PRIMARY KEY,
  model VARCHAR NOT NULL,
  vector FLOAT[] NOT NULL,
  created_at TIMESTAMP NOT NULL
);

CREATE VIEW ad_embeddings AS
SELECT ad_id, model, text_hash, vector, created_at FROM occupations_embeddings;
