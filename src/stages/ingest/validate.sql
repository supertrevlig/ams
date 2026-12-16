-- Typed read_json columns reject incompatible types, but missing keys become
-- NULL. Check the required source shape before applying any snapshot delta.
WITH invalid AS (
  SELECT id,
    CASE
      WHEN id IS NULL OR trim(id) = '' THEN 'id'
      WHEN firstSeen IS NULL THEN 'firstSeen'
      WHEN isValid IS NULL THEN 'isValid'
      WHEN brief_description IS NULL THEN 'brief_description'
      WHEN sourceLinks IS NULL THEN 'sourceLinks'
      WHEN len(list_filter(sourceLinks, lambda x: x IS NULL OR x.link IS NULL OR trim(x.link) = '')) > 0
        THEN 'sourceLinks[].link'
      WHEN workplace_addresses IS NULL THEN 'workplace_addresses'
      WHEN len(list_filter(workplace_addresses, lambda x: x IS NULL)) > 0
        THEN 'workplace_addresses[]'
      WHEN originalJobPosting IS NULL THEN 'originalJobPosting'
      WHEN originalJobPosting.title IS NULL OR trim(originalJobPosting.title) = ''
        THEN 'originalJobPosting.title'
      WHEN originalJobPosting.url IS NULL OR trim(originalJobPosting.url) = ''
        THEN 'originalJobPosting.url'
      WHEN originalJobPosting.datePosted IS NULL THEN 'originalJobPosting.datePosted'
    END AS field
  FROM staging
)
SELECT id, field FROM invalid WHERE field IS NOT NULL LIMIT 1;
