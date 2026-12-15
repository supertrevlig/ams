-- Track which ad revision a vector was built from. The SQL text hash was
-- unreliable: DuckDB counts a leading UTF-8 BOM while the Node client strips
-- it, so identical text hashed differently. canonical_hash is computed in
-- stage 1 from the same archive record and is stable across clients.
ALTER TABLE occupations_embeddings ADD COLUMN source_hash VARCHAR;

UPDATE occupations_embeddings AS e
SET source_hash = a.canonical_hash
FROM ads AS a
WHERE a.id = e.ad_id;
