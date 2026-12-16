-- Narrow text and resolution revisions. canonical_hash keeps driving change
-- events; stage 2 refetch and stage 3 embeddings/assignments switch to hashes
-- that ignore source JSON key order, date churn and link order.
ALTER TABLE ingest_ads ADD COLUMN text_hash VARCHAR;
ALTER TABLE ingest_ads ADD COLUMN resolution_hash VARCHAR;

UPDATE ingest_ads SET
  text_hash = md5(
    coalesce(headline, '') || chr(10) ||
    coalesce(brief_description, '')
  ),
  resolution_hash = md5(
    coalesce(headline, '') || chr(10) ||
    coalesce(brief_description, '') || chr(31) ||
    coalesce(employer_name, '') || chr(31) ||
    coalesce(url, '') || chr(31) ||
    coalesce(array_to_string(list_sort(list_transform(source_links,
      lambda x: coalesce(x.displayname, '') || chr(28) || coalesce(x.link, ''))), chr(30)), '')
  );

ALTER TABLE fulltext_targets ADD COLUMN source_resolution_hash VARCHAR;

UPDATE fulltext_targets t
SET source_resolution_hash = a.resolution_hash
FROM ads a
WHERE a.id = t.ad_id;

-- The current ad vectors were built from the current documents, so adopt the
-- new revision without re-embedding.
UPDATE occupations_embeddings e
SET source_hash = md5(
  coalesce(a.headline, '') || chr(31) ||
  CASE
    WHEN d.text IS NOT NULL THEN coalesce(d.content_hash, '')
    ELSE md5(coalesce(a.brief_description, ''))
  END
)
FROM ads a
LEFT JOIN ad_documents d ON d.ad_id = a.id
WHERE e.ad_id = a.id;

UPDATE occupations_assignments g
SET source_hash = md5(
  coalesce(a.text_hash, '') || chr(31) ||
  coalesce(d.content_hash, '') || chr(31) ||
  coalesce(json_extract_string(a.occupation, '$.occupationalCategory.codeValue'), '') || chr(31) ||
  coalesce(json_extract_string(a.occupation, '$.name'), '')
)
FROM ads a
LEFT JOIN ad_documents d ON d.ad_id = a.id
WHERE g.ad_id = a.id;

DELETE FROM occupations_embeddings WHERE ad_id NOT IN (SELECT id FROM ads);
DELETE FROM occupations_assignments WHERE ad_id NOT IN (SELECT id FROM ads);
