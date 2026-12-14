# Job Ad Pipeline — Plan

Status: stage 1 (milestones 1–6) implemented; acceptance passes. This document is the handoff for a fresh session.

## Goal

A locally run, multi-stage data pipeline over Swedish job ads from Arbetsförmedlingen's JobAd Links dataset.

Stage 1 (this document's scope): fetch the daily snapshot, load it into DuckDB, compute the day-over-day delta.

Later stages will be added to the same repo and are expected to include normalization, full-text resolution from source links, deduplication, and possibly enrichment. The structure below is designed so that adding them does not require moving existing code.

## Locked decisions

| Decision | Value |
| --- | --- |
| Language | TypeScript |
| Runtime | Node 26 (type stripping, no build step) |
| Query engine / store | DuckDB, single file |
| DuckDB binding | `@duckdb/node-api` 2.0.1-r.1 |
| Ingestion mode | Daily snapshot file only (not the search API) |
| Schedule | Manual, once a day |
| Backfill | None |
| Initial scope | Today's snapshot only |
| Execution | Local |
| Data location | `data/` inside the project |

Deliberately excluded from stage 1: scheduler, retry loop, lockfile, backfill, schema-history tracking, Zod, Parquet export, manifest files.

## What the data source actually is

The page at `https://data.arbetsformedlingen.se/dataservice/jobad-links/` fronts three distinct things:

| Thing | Endpoint | Shape |
| --- | --- | --- |
| Search API | `https://links.api.jobtechdev.se/joblinks` | JSON, 100/page, `offset` ≤ 2000 → max 2,100 rows per query |
| Single ad | `https://links.api.jobtechdev.se/ad/{id}` | Same truncated shape as a search hit |
| Daily snapshot | `https://data.arbetsformedlingen.se/annonser/jobtechlinks/{YYYY-MM-DD}.tar.gz` | 38 MB gz → 307 MB JSONL, all current ads |

Swagger: `https://links.api.jobtechdev.se/swagger.json` (Swagger 2.0, API v1.4.7). Licence CC0, no key, no registration.

### Measured facts (2026-12-14)

- Snapshot contains **41,532 records**, all with `isValid = true`, zero duplicate `id`s. The search API reported `total.value = 41532` — the two agree.
- 38,837,443 bytes gzipped; member is `jobtechdev/minio/arkiv/output.json`, 321,515,290 bytes uncompressed, one JSON object per line, LF-terminated.
- Reading the full file in DuckDB with the explicit column contract below: **1.5 s**.
- File lands at **~17:14 UTC daily** (measured 17:13:51–17:14:56 across six consecutive days).
- **1,247 files** available, `2021-03-31` through today.
- New ads per day: **1,796–2,582 on weekdays**, 196–296 on weekends.
- `firstSeen` range within a snapshot: 2024-01-26 → 2026-12-14 (long-running ads persist almost 3 years).
- Stream + `JSON.parse` all records in Node 26: **7.7 s, 93 MB RSS**. Python equivalent: 14.5 s. Either is fine; Node is not the bottleneck.

### Gotchas

1. **The search API is not a bulk feed.** Docs: *"The search API is intended for searching not downloading all job ads."* Max 2,100 rows per query window, and weekday volume can exceed that.
2. **`published-after` accepts ISO but not epoch.** `published-after=1765660800000` returns HTTP 500. Use `YYYY-MM-DDTHH:MM:SS`.
3. **`publication_date` is day-granular** (`T00:00:00`), so all ads from a day tie on the sort key. Time-cursor paging is not possible.
4. **No full ad text anywhere.** `brief_description` is truncated by design to drive traffic to the original site. Full text requires fetching `sourceLinks[].link`.
5. **API and archive use different shapes** for the same concepts: `brief` vs `brief_description`, `source_links[{label,url}]` vs `sourceLinks[{displayName,link}]`, `employer.name` vs `originalJobPosting.hiringOrganization.name`. A normalizer is needed if both paths are ever used.
6. **`/annonser/jobtechlinks/output.json` at the bucket root is stale** — last modified 2023-03-28, 796 MB. Only the dated tarballs are current.
7. **~13% of records are cross-board duplicates.** 1,806 `(title, employer)` groups cover 5,525 records; the largest group has 80 copies. `id` is per-listing, not per-job. Dedupe is a design decision, not cleanup.
8. Ad text may contain personal data despite CC0. Storage of `brief_description` has GDPR implications.

### Archive record shape

Top-level keys:

```
application_deadline, brief_description, date_to_display_as_publish_date,
detected_language, firstSeen, hashsum, id, isValid, originalJobPosting,
original_source_links, sourceLinks, ssyk_lvl4, text_enrichments_results,
workplace_addresses
```

`originalJobPosting`: `@context, @type, baseSalary, datePosted, educationRequirements, employmentType, experienceRequirements, hiringOrganization, identifier, jobLocation, occupationalCategory, relevantOccupation, scraper, skills, title, totalJobOpenings, url, validThrough`.

Data-quality notes from the Dec 14 file:

- 867 records have no `application_deadline`.
- 5 records have `hiringOrganization.name: null`.
- `sourceLinks` length ranges 1–49 (1 for 36,624 records).
- `workplace_addresses` is empty in 19,136 records (46%).
- `ssyk_lvl4` is a four-digit string and leading zeros are significant (`"0110"`), so it is stored as text, not INTEGER.
- `relevantOccupation` is missing in 1,056 records. When present, `occupationalCategory` is an object in 39,925 records, a string in 217, and absent in 334. The whole field is stored as JSON.
- `jobLocation` is an object in most records and an array in some. It is not loaded; `workplace_addresses` covers location.
- No malformed lines. (An earlier claim of 2 bad lines was a Python text-mode artifact; a byte-level check found none, and Node parsed all 41,532.)

## Architecture

**TypeScript orchestrates; SQL does the work.** The 307 MB file never enters V8. No per-record JS parsing, no schema library duplicating what DuckDB already does.

Each stage is a folder with an `index.ts` exporting `run(opts): Promise<StageReport>`, plus any SQL it owns. The CLI maps a command name to a stage.

### Rules for future stages

1. **Stages communicate through views, not tables.** Stage 1 publishes `ads`. Stage 2 selects from `ads`, never from `ingest_ads` or `ingest_staging`. Physical storage can change without breaking downstream.
2. **Each stage owns a table prefix and never writes outside it.** `ingest_*`, `fulltext_*`, etc.
3. **Stage folders are black boxes.** No imports between stage folders. Shared imports go through `db.ts` / `log.ts`.
4. **`shared/` accepts only what two stages already use.** No `utils.ts`. A helper used once stays in its stage. This is the primary defense against clutter.
5. **One CLI, one report type.** Every stage returns a `StageReport` and prints the same summary block.
6. **One DuckDB file.** Stages join across each other's views. Manual sequential runs make the single-writer limit irrelevant.
7. **Two kinds of SQL, different rules.** Stage SQL (`load.sql`, `delta.sql`) lives in the stage folder and may be rewritten freely. Migrations are global, numbered, append-only, never edited after they run.

## Repo layout

```
README.md                     # stage table + data contracts only
PLAN.md                       # this file
package.json
tsconfig.json
.gitignore                    # data/, node_modules/

src/
  cli.ts                      # single entry: node src/cli.ts <stage> [flags]
  db.ts                       # open DuckDB, pragmas, migrate, close
  log.ts                      # ~40 lines, structured output
  stages/
    ingest/
      index.ts                # run(opts) => StageReport
      fetch.ts                # HEAD, download to .part, sha256, rename
      extract.ts              # tar -xOzf -> data/tmp/<date>.jsonl
      load.sql                # read_json -> staging
      delta.sql               # staging vs ingest_ads -> events
      ingest.test.ts
      fixtures/20-ads.jsonl

migrations/
  001_init.sql

data/                         # gitignored
  raw/2026-12-14.tar.gz
  tmp/
  jobad.duckdb
```

Adding a stage = one folder + one line in `cli.ts`. If a change requires touching three stages at once, the boundary is wrong.

## Stage 1 design

### Flow

```
00  resolve snapshot date (Europe/Stockholm, YYYY-MM-DD)
05  check stage_runs; exit 0 if this date already succeeded
10  HEAD tarball
      404 -> fail fast with "not published yet, expected after ~17:15 UTC"
15  download to data/raw/<date>.tar.gz.part
      verify byte count against content-length, compute sha256 (the source
      publishes no checksum), then atomic rename
20  tar -xOzf <tarball> jobtechdev/minio/arkiv/output.json > data/tmp/<date>.jsonl
25  DuckDB: BEGIN; staging; delta; update ads; record run; COMMIT
30  remove tmp jsonl, print report, exit 0
```

No retry loop: a 404 is reported plainly, because a human is running this.

**Idempotency is free.** Re-running the same date compares staging against current `ingest_ads`, finds no differences, writes zero events, and exits 0. A failed run rolls back the transaction. No `--reset` flag needed.

### Tables (migrations/001_init.sql)

- `schema_migrations(version INTEGER PK, applied_at TIMESTAMP)` — created by `db.ts` before applying numbered files
- `stage_runs(stage VARCHAR, run_date DATE, status VARCHAR, records_raw INTEGER, inserted INTEGER, updated INTEGER, deleted INTEGER, duration_ms BIGINT, error VARCHAR, started_at TIMESTAMP, finished_at TIMESTAMP, PRIMARY KEY (stage, run_date, started_at))` — `status` is `success | failed`. A failed run rolls back its data transaction, then commits a `failed` row separately. A `success` row makes reruns skip before the HEAD request. Timestamps are UTC.
- `ingest_ads(...)` — current state, one row per `id`, flattened: `headline, employer_name, employer_url, url, identifier, employment_type, date_posted, valid_through, application_deadline, published_at, first_seen, detected_language, is_valid, ssyk_lvl4, occupation, brief_description, source_links, workplace_addresses, text_enrichments_results, source_hash, canonical_hash, first_seen_snapshot, last_seen_snapshot`
- `ingest_ad_events(snapshot_date, id, event, hash_before, hash_after)` — `inserted | updated | deleted`
- Views: `ads` over `ingest_ads`, `ad_events` over `ingest_ad_events`, `jobs_deduped` (see below)

`text_enrichments_results` is stored as a `JSON` column, not a typed struct: it is the largest and least stable part of the record, and later stages will query it with `json_extract`.

### Load

Use `read_json` with explicit `columns`, not `read_json_auto`. Explicit columns are the schema contract: a type change fails the load instead of silently yielding NULLs.

```sql
CREATE OR REPLACE TEMP TABLE staging AS
SELECT * FROM read_json($path, format='newline_delimited', columns={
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
});
```

Verified against all 41,532 records on 2026-12-14: this contract loads cleanly in 1.5 s. Extra JSON keys (`*_concept_id` inside `workplace_addresses`, `skills` etc. inside `originalJobPosting`) are ignored by the explicit struct types. Polymorphic fields stay JSON (`relevantOccupation`) or are dropped (`jobLocation`). `read_json_objects` remains the escape hatch if another field resists typing.

### Delta

`canonical_hash` is our own hash over the fields we care about, not the source's `hashsum` (we do not control what that covers).

```sql
INSERT INTO ingest_ad_events
SELECT $snapshot_date, coalesce(n.id, a.id),
  CASE WHEN a.id IS NULL THEN 'inserted'
       WHEN n.id IS NULL THEN 'deleted'
       ELSE 'updated' END,
  a.canonical_hash, n.canonical_hash
FROM staging n
FULL OUTER JOIN ingest_ads a USING (id)
WHERE a.id IS NULL OR n.id IS NULL
   OR n.canonical_hash IS DISTINCT FROM a.canonical_hash;
```

Then delete removed ids and upsert changed/added rows into `ingest_ads`.

Implemented in `delta.sql` with two deviations, both measured:

- `canonical_hash` is `md5` over the flattened content columns: title, employer name/url, ad url, identifier, employment type, date posted, valid through, application deadline, publish date, language, validity, SSYK, occupation JSON, description, source links, workplace addresses. Source `firstSeen`/`hashsum` and the enrichment JSON are excluded, so enrichment-only churn does not emit events.
- The current state is rebuilt with `DELETE` + vectorized `INSERT`, not `UPDATE`. DuckDB's row-wise `UPDATE ... FROM` over this wide table measured **563 s** for a no-op day versus **3.3 s** for the rebuild. `previous` supplies `first_seen_snapshot`; `last_seen_snapshot` advances for every ad in the snapshot.

`--dry-run` runs staging and delta, reports the counts, then rolls back.

Expiry is a disappearance, so `deleted` events are the only record that an ad closed. Keep them forever.

### Dedupe

Lossless at rest, changeable at query time:

```sql
CREATE VIEW jobs_deduped AS
SELECT * FROM ads
QUALIFY row_number() OVER (
  PARTITION BY lower(trim(headline)), lower(trim(employer_name))
  ORDER BY first_seen
) = 1;
```

DuckDB has no `normalize()`; accent folding would be `strip_accents`, deferred until stage 2 owns real normalization.

### CLI

```
node src/cli.ts ingest                 # today, Europe/Stockholm
node src/cli.ts ingest --date 2026-12-14
node src/cli.ts ingest --dry-run       # run staging + delta, print counts, roll back
npx tsc --noEmit
node --test
```

Node 26 strips types, so no build step. `@duckdb/node-api` is the only runtime dependency.

### Output

```
snapshot   2026-12-14
records    41,532
inserted   41,532   updated 0   deleted 0
rejected   0
ads total  41,532
duration   9.4s
raw kept   data/raw/2026-12-14.tar.gz (38 MB)
```

## Config

`tsconfig.json`: `module: "nodenext"`, `target: "es2025"`, `strict: true`, `noEmit: true`, `allowImportingTsExtensions: true`, `erasableSyntaxOnly: true`, plus `verbatimModuleSyntax: true` and `types: ["node"]`.

`erasableSyntaxOnly` makes the compiler reject syntax that Node's type stripping cannot handle (enums, namespaces, parameter properties), so `node src/cli.ts` can never drift from `tsc --noEmit`. Relative imports must end in `.ts`.

DuckDB pragmas: set `threads` and a memory limit explicitly; the delta join will otherwise request a lot of memory for sorting. Also set `TimeZone = 'UTC'` so `current_timestamp` and bound ISO timestamps agree.

## TypeScript details

- `node:util` `parseArgs` for flags. No CLI library.
- Date: `Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Stockholm' })` → `YYYY-MM-DD`.
- Download: `fetch` → `Readable.fromWeb` → `pipeline` → `.part` file, hashing in a `Transform`. Never `arrayBuffer()`.
- Extract: `spawn('tar', ['-xOzf', file, member], { stdio: ['ignore', fd, 'inherit'] })`. No `tar` npm package.
- Tests: `node:test`, colocated `*.test.ts`, fixtures per stage.

## Milestones

1. Scaffold: `package.json`, `tsconfig.json`, `.gitignore`, `db.ts`, `log.ts`, `cli.ts`, `migrations/001_init.sql`. — done.
2. Fetch + extract for a single date, verified by sha256 and file size. — done.
3. Load one snapshot into DuckDB using the verified column contract. — done (staging only; the run rolls back until delta exists).
4. Delta and `ingest_ads` upsert; `ads` and `ad_events` views. — done (rebuild instead of UPDATE; see Delta).
5. Report output and `stage_runs` bookkeeping. — done.
6. Fixture + test covering: null `hiringOrganization.name`, 49-element `sourceLinks`, empty `workplace_addresses`, missing `application_deadline`, `text_enrichments_results` as JSON. — done (plus rerun, insert/update/delete, dry-run tests).

## Acceptance

1. `node src/cli.ts ingest` today → 41,532 rows in `ads`, same count of `inserted` events, exit 0.
2. Run again → `inserted 0`, same totals, exit 0.
3. `duckdb data/jobad.duckdb -c "select count(*) from ads"` (or a Node one-liner) agrees with the printed count.
4. `node --test` passes.
5. `npx tsc --noEmit` passes.

Note: `2026-12-14.tar.gz` was already published at 17:14 UTC, so the first run works immediately. A copy from the investigation exists at `/tmp/opencode/jl/2026-12-14.tar.gz`, but the first real run should re-download through the code path so the fetch is exercised.

## Open questions

1. **Tarball retention.** `data/raw/` grows ~14 GB/year. Current default: keep every tarball, since it is the only replay source. Confirm or switch to delete-after-load.
2. **Backfill.** Not wanted now. The design supports it later via `--date` in a loop, resumable through `stage_runs`. Worth revisiting: 1,247 daily snapshots reconstruct ad-level history back to 2021.
3. **Dedupe key.** `(title, employer)` is crude. Revisit when stage 2 exists.

## Notes

- The job had prior investigation done against the live API and bucket; all numbers above are measured, not estimated.
- `fixtures/20-ads.jsonl` is synthetic (fictional employers and text) so no real ad text is committed.
- `opencode.jsonc` in this repo is missing a comma after the `opencode.jsonc` permission entry, so it does not parse. Also check whether the key should be `permission` (singular) per the schema. Unrelated to this plan; not touched.
