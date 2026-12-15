# Stage 2: full text

Implementation plan for resolving every ad in `ads` to its full text.
Status: implemented and backfilled; see Results.

Stage 2 answers one question per ad: where is the complete ad text, and how do
we fetch it once? It publishes `ad_documents` for later stages. It does not
normalize, deduplicate, or enrich.

## What the sample showed

Measured against the 2026-12-14 snapshot (41,532 ads), with read-only probes.

- `url` is present and unique for all 41,532 ads; 39,925 (96%) are
  `arbetsformedlingen.se/platsbanken/annonser/<id>`.
- `employer_url` is present for 25,848 ads but has only 5,169 distinct values.
  19,239 of them (74%) are bare site roots. One teamtailor root covers 406 ads.
- In a 100-ad audit against the API's `application_details.url`:
  29 had no `employer_url`, 7 matched exactly, 37 shared a host but not a path,
  15 were a different host, 12 had no application URL at all.
- `employer_url` is therefore not the ad locator. It is a company landing page.
- The Platsbanken page itself is a JS shell: 125 KB of HTML, 1.7 KB of text,
  generic meta tags. No ad body, no link to the ad body.
- `GET https://jobsearch.api.jobtechdev.se/ad/<platsbankenId>` returns the full
  ad: 100/100 HTTP 200 in the sample, text a median 13.9x longer than
  `brief_description` (range 3.3x to 37.4x), plus `application_details.url`
  (the real ad/apply location) and richer fields than the archive.
- 4 of the 100 were `removed: true` with empty text; all had `valid_through`
  equal to the snapshot date. The API drops expired ads the next day.
  1,081 ads in the current DB are already past `valid_through`.
- 1,607 ads point at external boards. 334 have a Platsbanken mirror in
  `source_links`; the remaining ~1,273 render their ad server-side and need
  HTML crawling. `studentjob`, `ledigajobb`, `thehub`, `ingenjorsjobb` ship a
  schema.org `JobPosting` JSON-LD block. `offentligajobb` has none.
  `saljpoolen` redirects to `intenso.se`, a JS app (59 ads; 36 have another
  board link, 23 do not).

Rejected alternative: crawl employer or Platsbanken pages for all ads. The
Platsbanken page holds no text without a headless browser; 41k renders is not
viable, and the API is the documented per-ad lookup.

## Approved decisions

1. Per-ad `GET /ad/<id>` is sanctioned. Bulk dataset ingestion through the
   search API stays forbidden. `AGENTS.md` is amended accordingly.
2. Backfill in batches with `--limit`; smoke test 500, then run the rest.
3. Keep the raw API response in `document_json`.
4. Skip `intenso.se` / `saljpoolen.se`; no headless browser. Verified: 36 of
   those ads resolve through another board link, so only 23 end up unsupported.
5. No new HTML parser dependency. JSON-LD by scanner, fallback by tag strip.
6. Refetch on `canonical_hash` change only; `--refresh` overrides. No TTL.

## Layout

```
migrations/002_fulltext.sql
src/stages/fulltext/
  index.ts          run(): candidate query, orchestration, stage_runs
  resolve.ts        ad -> target (platsbanken id or external url)
  api.ts            JobSearch client
  crawl.ts          robots, HTTP, JSON-LD + fallback extraction
  batch.ts          NDJSON buffer, read_json load, delete+insert
  fulltext.test.ts
  fixtures/         synthetic HTML, robots.txt
```

One stage folder, one line in `src/cli.ts`. No imports from `ingest/`.

## Schema (migration 002)

```sql
CREATE TABLE fulltext_targets (
  ad_id VARCHAR PRIMARY KEY,
  doc_key VARCHAR NOT NULL,
  kind VARCHAR NOT NULL CHECK (kind IN ('platsbanken', 'external')),
  target_url VARCHAR NOT NULL,
  source_canonical_hash VARCHAR NOT NULL,
  resolved_at TIMESTAMP NOT NULL
);

CREATE TABLE fulltext_documents (
  doc_key VARCHAR PRIMARY KEY,
  kind VARCHAR NOT NULL,
  source_url VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  http_status INTEGER,
  fetched_at TIMESTAMP NOT NULL,
  content_hash VARCHAR,
  text VARCHAR,
  text_html VARCHAR,
  lang VARCHAR,
  headline VARCHAR,
  employer_name VARCHAR,
  application_url VARCHAR,
  document_json JSON,
  bytes BIGINT,
  duration_ms BIGINT,
  error VARCHAR
);

-- Append-only attempt log.
CREATE TABLE fulltext_fetches (
  doc_key VARCHAR NOT NULL,
  attempted_at TIMESTAMP NOT NULL,
  status VARCHAR NOT NULL,
  http_status INTEGER,
  duration_ms BIGINT,
  error VARCHAR,
  PRIMARY KEY (doc_key, attempted_at)
);

CREATE TABLE fulltext_robots (
  host VARCHAR PRIMARY KEY,
  body VARCHAR NOT NULL,
  fetched_at TIMESTAMP NOT NULL
);

CREATE VIEW ad_documents AS
SELECT
  a.id AS ad_id,
  t.doc_key,
  coalesce(t.kind, 'none') AS kind,
  t.target_url,
  d.source_url,
  d.status,
  d.http_status,
  d.lang,
  d.headline,
  d.employer_name,
  d.application_url,
  d.text,
  d.text_html,
  d.content_hash,
  d.fetched_at,
  d.error
FROM ads a
LEFT JOIN fulltext_targets t ON t.ad_id = a.id
LEFT JOIN fulltext_documents d ON d.doc_key = t.doc_key;
```

`ad_documents` always has one row per live ad; `status IS NULL` means not
fetched yet. `document_json` stays on `fulltext_documents` until a later
migration exposes specific fields through the view.

Statuses: `ok`, `removed`, `blocked`, `http_error`, `empty`, `parse_error`,
`unsupported`. `removed` is the API saying the ad expired. Failures are stored
so the report is complete and the next run can retry.

## Resolution

Per ad, in order:

1. `url` contains `arbetsformedlingen.se/platsbanken/annonser/<id>` ->
   `doc_key = pb:<id>`, `kind = platsbanken`.
2. Otherwise the first `source_links` entry with that pattern ->
   `pb:<id>`, `kind = platsbanken` (mirror).
3. Otherwise `doc_key = url:<sha1(canonical url)>`, `kind = external`,
   target `url`. Try the other `source_links` for the same ad if extraction
   fails.
4. Otherwise `status = unsupported`.

`employer_url` is never a target.

Canonical URL: lowercase scheme and host, drop the fragment, drop default
ports, strip `utm_*`, `ps`, `ref`, `source`, keep other params, strip a
trailing slash except on the root.

SQL extracts the Platsbanken id with
`regexp_extract(x, 'arbetsformedlingen\.se/platsbanken/annonser/(\d+)', 1)`;
an empty string means no match.

Mirror sanity check: compare normalized (lowercase, non-alphanumerics removed)
API headline and employer against the archive row. If neither contains the
other and the employer names do not overlap, do not trust the mirror; fall
back to crawling the ad's own `url` and record `mirror_mismatch` in the log.
This guards the 334 mirror candidates.

## Fetching

API pool: 4 concurrent, no added delay, 20 s timeout, 3 attempts with 1 s / 4 s
/ 9 s backoff on 429, 5xx, or network error. 404 is permanent.
Crawl pool: 4 concurrent overall, 2 per host, minimum 1 s between requests to
the same host, 30 s timeout, 5 redirects, 5 MB body cap. Robots is checked per
host and cached for 24 h in `fulltext_robots`. A 4xx robots response means
allow; a 5xx means block that host for the run. Crawl-delay is honored.

User agent: `ams-pipeline/0.1`. Only http and https targets.

Skip set: `saljpoolen.se` and `intenso.se` are recorded as `unsupported`
without a request, because the ad body is client-rendered.

## Extraction

1. Scan `<script type="application/ld+json">` blocks, parse JSON, unwrap arrays
   and `@graph`, find `@type` containing `JobPosting`.
   Take `description` (HTML string), decode entities, strip tags.
   Also capture `title`, `hiringOrganization.name`, and `url`.
2. Else strip `script`, `style`, `noscript`, `svg`, `template`, `header`,
   `footer`, `nav`, `aside`, `form` blocks, strip remaining tags, decode
   entities, collapse whitespace.
3. Text under 200 characters -> `empty`; try the next source link.

`text` is plain text, `text_html` is the description HTML when available,
`content_hash = md5(text)`. Entity decoding covers the common named set,
decimal and hex numeric entities; unknown entities are left as-is.

## Run loop

1. Candidate query:

```sql
SELECT a.id, a.url, a.source_links, a.canonical_hash
FROM ads a
LEFT JOIN fulltext_targets t ON t.ad_id = a.id
LEFT JOIN fulltext_documents d ON d.doc_key = t.doc_key
WHERE t.ad_id IS NULL
   OR d.doc_key IS NULL
   OR d.status <> 'ok'
   OR t.source_canonical_hash <> a.canonical_hash
```

`--refresh` drops the hash condition. `--limit N` caps each phase separately:
API documents after dedupe, and crawled pages. Candidates are ordered with
already-expired ads last, then `valid_through ASC NULLS LAST, md5(id)`, so
live ads that expire soonest are fetched first.

2. Resolve candidates, delete and reinsert their `fulltext_targets` rows.
3. Group by `doc_key`; a mirrored document is fetched once for all ads.
4. Fetch, buffering results to NDJSON every 500 documents.
5. Load each batch with `read_json` and explicit columns, then
   `DELETE ... WHERE doc_key IN (...)` plus `INSERT` for documents and targets;
   append to `fulltext_fetches`. No row-wise updates.
6. Write a `stage_runs` row (`stage = 'fulltext'`, `run_date` = `--date` or
   today Stockholm). `status = 'success'` means the stage completed, not that
   every document succeeded; failures are summarized in `error` and detailed
   in `fulltext_fetches`.
7. Delete batch files.

Dry run resolves and reports counts only: no network, no writes.

## CLI and report

`node src/cli.ts fulltext [--limit N] [--refresh] [--dry-run] [--date]`.

`StageOptions` gains optional `limit` and `refresh`; `StageReport` gains
optional `metrics: Array<[label, value]>`, printed after `duration`. Stage 1
output is unchanged.

Report:

```
snapshot   2026-12-15
records    41,532
inserted   39,925   updated 0   deleted 0
rejected   0
ads total  41,532
duration   52.1s
resolved   39,925 api   1,273 crawl   59 unsupported
cached     0
text       98 MB
```

`package.json` gets `"fulltext": "node src/cli.ts fulltext"`.

## Tests

`node --test`, colocated, synthetic fixtures, no real network. A `node:http`
server on 127.0.0.1:0 stands in for the API and for board pages; `execute()`
takes injectable bases while `run` uses the real ones.

1. Resolution: Platsbanken url, source-link mirror, external, unsupported.
2. Dedupe: two ads, one mirror, one fetch.
3. API: full text, `removed`, 404, 500 then success.
4. JSON-LD: plain and `@graph`.
5. Fallback extraction and empty shell.
6. Robots disallow, crawl-delay, robots 5xx.
7. Mirror mismatch falls back to the ad url.
8. `--limit` counts distinct documents.
9. Dry run: counts, no writes, no network.
10. Rerun: cached when hash is unchanged, refetch when it changed.
11. Batch loader with 1,200 documents.

## Milestones

1. Migration 002, resolver, `ad_documents`, resolver tests.
   Done when `SELECT count(*) FROM ad_documents` equals the ad count and every
   kind count matches the measured split.
2. API client, batch loader, `--limit`/`--dry-run`, tests.
   Done when a 500-ad smoke run writes `ok` documents with plausible text and
   no failures.
3. Crawler: robots, JSON-LD, fallback, throttling, mirror check, tests.
   Done when a 30-ad external sample (studentjob, ledigajobb, offentligajobb)
   yields texts over 1,000 chars, robots denial is recorded, and no document is
   fetched twice.
4. CLI/report, README and AGENTS updates, full backfill.
   Done when the full run completes, `ok` covers all live ads minus the
   documented gaps, and `npx tsc --noEmit` and `node --test` pass.

## Acceptance

- `ad_documents` has 41,532 rows.
- `ok` covers ~39,900 Platsbanken ads plus ~1,200 crawled ads.
- `removed` matches ads expired before the fetch; `unsupported` is the
  saljpoolen ads with no crawlable alternate (23 at the current snapshot).
- Backfill of 41,532 ads finishes in about an hour at 4 concurrent.
- Re-running immediately does zero network calls.

## Results

Backfill on 2026-12-15, after the migration and the two smoke runs.

- 41,532 ads; 41,509 have a document target; 23 `saljpoolen` ads have no
  crawlable link.
- 39,633 ads have `ok` text (38,059 Platsbanken documents plus 1,226 external
  documents; the difference is mirrored ads sharing a document).
- 1,866 ads are `removed`: expired before the fetch or during the backfill.
- 9 documents failed: 4 genuinely 404 on ingenjorsjobb, 5 extracted under 200
  characters (short or placeholder ads). They retry on every run.
- 29 of 30 sampled external pages exceeded 1,000 characters; the exception was
  a genuine 421-character ad. 36,952 of the 39,633 `ok` ads are over 1,000.
- Median text: 3,115 characters Platsbanken, 3,835 external.
- Backfill took about 32 minutes; the database is 281 MB.
- Re-running the stage now processes only the 10 failing ads and 23
  unsupported; no API requests, 9 page retries.

## Docs to update

- `README.md`: stage table row, `ad_documents` contract, dataset note that the
  archive has no full text and the API is the per-ad source.
- `AGENTS.md`: replace "do not ingest through it" with "no bulk dataset
  ingestion; per-ad lookup by id is the sanctioned path"; add stage 2
  semantics (doc keys, statuses, refetch rule, `employer_url` is never a
  target).

## Risks

- Unknown API rate limits; 429 is retried with backoff but a low ceiling would
  lengthen the backfill.
- Ads can expire between snapshot and fetch; those become `removed` and only
  keep `brief_description`.
- `source_links` mirrors may be wrong; the headline/employer check catches the
  clear cases only.
- `intenso.se` ads stay without full text.
- The DuckDB write lock must be free; close any open CLI session first.
