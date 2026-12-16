-- Stage 1 delta: flatten staging, hash content, log events, upsert current state.
-- canonical_hash covers the ad content we track. Source housekeeping (firstSeen,
-- hashsum) and derived enrichments are deliberately excluded.

CREATE OR REPLACE TEMP VIEW staged AS
SELECT
  id,
  originalJobPosting.title AS headline,
  originalJobPosting.hiringOrganization.name AS employer_name,
  originalJobPosting.hiringOrganization.url AS employer_url,
  originalJobPosting.url AS url,
  originalJobPosting.identifier AS identifier,
  originalJobPosting.employmentType AS employment_type,
  originalJobPosting.datePosted AS date_posted,
  originalJobPosting.validThrough AS valid_through,
  application_deadline,
  date_to_display_as_publish_date AS published_at,
  firstSeen AS first_seen,
  detected_language,
  isValid AS is_valid,
  ssyk_lvl4,
  originalJobPosting.relevantOccupation AS occupation,
  brief_description,
  sourceLinks AS source_links,
  workplace_addresses,
  text_enrichments_results,
  hashsum AS source_hash,
  md5(concat_ws(
    chr(31),
    CAST(originalJobPosting.title AS VARCHAR),
    CAST(originalJobPosting.hiringOrganization.name AS VARCHAR),
    CAST(originalJobPosting.hiringOrganization.url AS VARCHAR),
    CAST(originalJobPosting.url AS VARCHAR),
    CAST(originalJobPosting.identifier AS VARCHAR),
    CAST(originalJobPosting.employmentType AS VARCHAR),
    CAST(originalJobPosting.datePosted AS VARCHAR),
    CAST(originalJobPosting.validThrough AS VARCHAR),
    CAST(application_deadline AS VARCHAR),
    CAST(date_to_display_as_publish_date AS VARCHAR),
    CAST(detected_language AS VARCHAR),
    CAST(isValid AS VARCHAR),
    CAST(ssyk_lvl4 AS VARCHAR),
    CAST(originalJobPosting.relevantOccupation AS VARCHAR),
    CAST(brief_description AS VARCHAR),
    CAST(sourceLinks AS VARCHAR),
    CAST(workplace_addresses AS VARCHAR)
  )) AS canonical_hash,
  -- Narrow revisions. canonical_hash still drives change events; these drive
  -- refetch and re-embed so date, occupation-key-order and link-order churn
  -- do not reprocess the corpus. text_hash is headline plus brief;
  -- resolution_hash adds the fields target resolution reads.
  md5(
    coalesce(originalJobPosting.title, '') || chr(10) ||
    coalesce(brief_description, '')
  ) AS text_hash,
  md5(
    coalesce(originalJobPosting.title, '') || chr(10) ||
    coalesce(brief_description, '') || chr(31) ||
    coalesce(originalJobPosting.hiringOrganization.name, '') || chr(31) ||
    coalesce(originalJobPosting.url, '') || chr(31) ||
    coalesce(array_to_string(list_sort(list_transform(sourceLinks,
      lambda x: coalesce(x.displayname, '') || chr(28) || coalesce(x.link, ''))), chr(30)), '')
  ) AS resolution_hash
FROM staging;

CREATE OR REPLACE TEMP VIEW changes AS
SELECT
  CASE
    WHEN a.id IS NULL THEN 'inserted'
    WHEN s.id IS NULL THEN 'deleted'
    ELSE 'updated'
  END AS event,
  coalesce(s.id, a.id) AS id,
  a.canonical_hash AS hash_before,
  s.canonical_hash AS hash_after
FROM staged AS s
FULL OUTER JOIN ingest_ads AS a USING (id)
WHERE a.id IS NULL OR s.id IS NULL OR s.canonical_hash IS DISTINCT FROM a.canonical_hash;

INSERT INTO ingest_ad_events (snapshot_date, id, event, hash_before, hash_after)
SELECT $snapshot_date, id, event, hash_before, hash_after
FROM changes;

-- Current state is rebuilt from staging each run: DuckDB's row-wise UPDATE over
-- this wide table is ~100x slower than a vectorized delete + insert. The
-- previous state only contributes first_seen_snapshot; last_seen advances to
-- this run for every ad present in the snapshot.
CREATE OR REPLACE TEMP TABLE previous AS
SELECT id, first_seen_snapshot
FROM ingest_ads;

DELETE FROM ingest_ads;

INSERT INTO ingest_ads (
  id, headline, employer_name, employer_url, url, identifier, employment_type,
  date_posted, valid_through, application_deadline, published_at, first_seen,
  detected_language, is_valid, ssyk_lvl4, occupation, brief_description,
  source_links, workplace_addresses, text_enrichments_results, source_hash,
  canonical_hash, text_hash, resolution_hash, first_seen_snapshot, last_seen_snapshot
)
SELECT
  s.id, s.headline, s.employer_name, s.employer_url, s.url, s.identifier, s.employment_type,
  s.date_posted, s.valid_through, s.application_deadline, s.published_at, s.first_seen,
  s.detected_language, s.is_valid, s.ssyk_lvl4, s.occupation, s.brief_description,
  s.source_links, s.workplace_addresses, s.text_enrichments_results, s.source_hash,
  s.canonical_hash, s.text_hash, s.resolution_hash,
  coalesce(p.first_seen_snapshot, $snapshot_date),
  $snapshot_date
FROM staged AS s
LEFT JOIN previous AS p USING (id);
