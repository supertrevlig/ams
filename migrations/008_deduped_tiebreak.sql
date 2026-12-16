-- The dedupe key is crude by design, but the representative must be
-- deterministic. Without the id tie-break, ads with identical headline,
-- employer and first_seen can swap between query runs, changing location
-- filters and pagination counts.
CREATE OR REPLACE VIEW jobs_deduped AS
SELECT *
FROM ads
QUALIFY row_number() OVER (
  PARTITION BY lower(trim(headline)), lower(trim(employer_name))
  ORDER BY first_seen, id
) = 1;
