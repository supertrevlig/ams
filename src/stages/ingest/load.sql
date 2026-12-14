-- Stage 1 load: typed read of the extracted JSONL into an ephemeral staging table.
-- Column contract verified against all 41,532 records of the 2026-12-14 snapshot.

CREATE OR REPLACE TEMP TABLE staging AS
SELECT *
FROM read_json(
  $path,
  format = 'newline_delimited',
  columns = {
    id: 'VARCHAR',
    firstSeen: 'TIMESTAMP',
    isValid: 'BOOLEAN',
    hashsum: 'VARCHAR',
    detected_language: 'VARCHAR',
    application_deadline: 'TIMESTAMP',
    brief_description: 'VARCHAR',
    date_to_display_as_publish_date: 'TIMESTAMP',
    ssyk_lvl4: 'VARCHAR',
    sourceLinks: 'STRUCT(displayName VARCHAR, link VARCHAR)[]',
    workplace_addresses: 'STRUCT(municipality VARCHAR, region VARCHAR, country VARCHAR)[]',
    text_enrichments_results: 'JSON',
    originalJobPosting: 'STRUCT(
      title VARCHAR,
      url VARCHAR,
      identifier VARCHAR,
      employmentType VARCHAR,
      datePosted DATE,
      validThrough DATE,
      hiringOrganization STRUCT(name VARCHAR, url VARCHAR),
      relevantOccupation JSON
    )'
  }
);
