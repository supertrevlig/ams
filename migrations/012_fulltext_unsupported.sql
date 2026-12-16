-- Terminal no-link resolution, scoped to the input revision. A changed ad
-- becomes eligible for resolution again without deleting historical documents.
CREATE TABLE fulltext_unsupported (
  ad_id VARCHAR PRIMARY KEY,
  source_resolution_hash VARCHAR NOT NULL,
  reason VARCHAR NOT NULL,
  resolved_at TIMESTAMP NOT NULL
);

CREATE OR REPLACE VIEW ad_documents AS
SELECT
  a.id AS ad_id,
  t.doc_key,
  coalesce(t.kind, 'none') AS kind,
  t.target_url,
  d.source_url,
  coalesce(d.status, CASE WHEN u.ad_id IS NOT NULL THEN 'unsupported' END) AS status,
  d.http_status,
  d.lang,
  d.headline,
  d.employer_name,
  d.application_url,
  d.text,
  d.text_html,
  d.content_hash,
  d.fetched_at,
  coalesce(d.error, u.reason) AS error
FROM ads a
LEFT JOIN fulltext_targets t ON t.ad_id = a.id
LEFT JOIN fulltext_documents d ON d.doc_key = t.doc_key
LEFT JOIN fulltext_unsupported u ON u.ad_id = a.id
  AND u.source_resolution_hash = coalesce(a.resolution_hash, '');
