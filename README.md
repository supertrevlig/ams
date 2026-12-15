# AMS — Swedish job ad pipeline

Local, multi-stage pipeline over the daily JobAd Links snapshot from
Arbetsförmedlingen. Stage 1 downloads the daily tarball, loads it into DuckDB,
and records day-over-day changes. Stage 2 resolves the full text of every ad.

Data is CC0. Everything runs locally; there is no scheduler and no retry loop.

## Requirements

- Node 26 (runs TypeScript directly via type stripping, no build step)
- `tar`
- `npm install`

## Usage

```
node src/cli.ts ingest                     # today, Europe/Stockholm
node src/cli.ts ingest --date 2026-12-14
node src/cli.ts ingest --dry-run           # stage + delta, then roll back

node src/cli.ts fulltext                   # resolve outstanding full text
node src/cli.ts fulltext --limit 500       # bounded batch
node src/cli.ts fulltext --dry-run         # report only, no network
node src/cli.ts fulltext --refresh         # refetch unchanged documents

npx tsc --noEmit
node --test
```

Stage 2 is incremental and resumable. It processes ads that are new, changed,
or missing a document; rerunning it only retries documents that failed.
`--limit` caps API documents and crawled pages separately. Stage 1 must run
first.

A snapshot is published around 17:15 UTC. Before then the run exits 1 with
"not published yet". A date that already succeeded is skipped before the
download. Failed attempts are recorded but do not block a retry.

## Dataset

Daily snapshot URL:

```
https://data.arbetsformedlingen.se/annonser/jobtechlinks/YYYY-MM-DD.tar.gz
```

- ~38 MB gzipped; member `jobtechdev/minio/arkiv/output.json`, ~307 MB of JSONL.
- Licence CC0, no key or registration.
- The 2026-12-14 file had 41,532 records, all `isValid = true`, unique `id`s.
- Tarballs are kept in `data/raw/` (~14 GB/year); nothing deletes them today.
- The bucket-root `output.json` is stale (2023). Only the dated tarballs are current.

Properties that shape downstream work:

- `id` is per listing, not per job. About 13% of records are cross-board duplicates.
- `brief_description` is truncated by the source; the archive carries no full
  text. Stage 2 resolves it (see `ad_documents`).
- `ssyk_lvl4` is a zero-padded string; leading zeros are significant.
- 867 of 41,532 records have no `application_deadline`; 5 have no employer name;
  19,136 have an empty `workplace_addresses`.
- `occupation` and `text_enrichments_results` are polymorphic JSON.
- `https://jobsearch.api.jobtechdev.se/ad/<id>` returns one full Platsbanken ad.
  It is a per-ad lookup, not a bulk feed; never ingest a dataset through it.
- The JobSearch API drops an ad after its `valid_through`, so expired ads keep
  only `brief_description`.
- The links API (`https://links.api.jobtechdev.se/joblinks`) is capped at 2,100
  rows per query and is not a bulk feed; do not ingest through it.
- The API and the archive use different shapes for the same fields; a normalizer
  is needed if both paths are ever used.

`employer_url` is not the ad. 25,848 ads have one, but they cover only 5,169
distinct values and 74% are bare site roots. Across two 100-ad audits, only 7
matched the API's application url exactly. Resolution uses `url` and
`source_links` instead.

Full text sources:

- Platsbanken ad pages are JS shells; the HTML carries no ad text. The per-ad
  JobSearch endpoint returns the full structured ad, a median 13.9× the
  archive's `brief_description`.
- `studentjob.se`, `ledigajobb.se`, `thehub.io`, and `ingenjorsjobb.se` expose a
  schema.org `JobPosting` JSON-LD block. `offentligajobb.se` has none;
  extraction falls back to a tag strip.
- `saljpoolen.se` redirects to `intenso.se`, which renders client-side. Ads with
  another board link are crawled there instead.

### Full text coverage (2026-12-15)

- 39,633 of 41,532 ads have `ok` text; 1,866 are `removed` (expired); 23 have
  no crawlable link.
- 39,285 documents: 38,059 Platsbanken and 1,226 external. The ad count is
  higher because mirrored ads share a document.
- Median 3,115 characters (Platsbanken) and 3,835 (external). 36,952 ads are
  over 1,000 characters.
- 9 documents failed: dead links and pages under 200 characters. They retry on
  every run.
- In a 30-page external sample, 30/30 were `ok`; 29 exceeded 1,000 characters
  and the exception was a genuine 421-character ad.

## Stages

| Stage | Command | Writes | Publishes |
| --- | --- | --- | --- |
| `ingest` | `node src/cli.ts ingest` | `ingest_ads`, `ingest_ad_events`, `stage_runs` | `ads`, `ad_events`, `jobs_deduped` |
| `fulltext` | `node src/cli.ts fulltext` | `fulltext_targets`, `fulltext_documents`, `fulltext_fetches`, `fulltext_robots` | `ad_documents` |

Later stages read the published views (`ads`, `ad_events`, `ad_documents`),
never the `ingest_*` or `fulltext_*` tables.

## Data contracts

The database is a single DuckDB file at `data/jobad.duckdb`. Raw tarballs are
kept in `data/raw/`. Both are gitignored. Migrations live in `migrations/`,
are numbered, and are never edited after they run.

### `ads` (view over `ingest_ads`)

One row per ad `id`, as of the most recent successful snapshot.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | VARCHAR | Source listing id, primary key |
| `headline` | VARCHAR | `originalJobPosting.title` |
| `employer_name` | VARCHAR | `hiringOrganization.name`, nullable |
| `employer_url` | VARCHAR | `hiringOrganization.url` |
| `url` | VARCHAR | Ad url |
| `identifier` | VARCHAR | Source identifier |
| `employment_type` | VARCHAR | Nullable |
| `date_posted` | DATE | |
| `valid_through` | DATE | Nullable |
| `application_deadline` | TIMESTAMP | Nullable |
| `published_at` | TIMESTAMP | `date_to_display_as_publish_date` |
| `first_seen` | TIMESTAMP | Source `firstSeen` |
| `detected_language` | VARCHAR | |
| `is_valid` | BOOLEAN | |
| `ssyk_lvl4` | VARCHAR | Text: leading zeros are significant |
| `occupation` | JSON | `relevantOccupation`, polymorphic |
| `brief_description` | VARCHAR | Truncated by the source |
| `source_links` | STRUCT(displayName, link)[] | |
| `workplace_addresses` | STRUCT(municipality, region, country)[] | Often empty |
| `text_enrichments_results` | JSON | |
| `source_hash` | VARCHAR | Source `hashsum` |
| `canonical_hash` | VARCHAR | MD5 over tracked content fields |
| `first_seen_snapshot` | DATE | First snapshot that contained the ad |
| `last_seen_snapshot` | DATE | Latest snapshot that contained the ad |

`canonical_hash` is an MD5 over headline, employer name/url, ad url, identifier,
employment type, date posted, valid through, application deadline,
`published_at`, language, validity, SSYK, occupation JSON, description, source
links, and workplace addresses. It deliberately excludes source
`firstSeen`/`hashsum` and `text_enrichments_results`, so enrichment-only changes
emit no event.

### `ad_events` (view over `ingest_ad_events`)

Append-only transition log. `deleted` is the only record that an ad closed.

| Column | Type |
| --- | --- |
| `snapshot_date` | DATE |
| `id` | VARCHAR |
| `event` | VARCHAR (`inserted`, `updated`, `deleted`) |
| `hash_before` | VARCHAR |
| `hash_after` | VARCHAR |

### `ad_documents` (view over `fulltext_*`)

One row per live ad. `status IS NULL` means no document has been resolved yet.

| Column | Type | Notes |
| --- | --- | --- |
| `ad_id` | VARCHAR | `ads.id` |
| `doc_key` | VARCHAR | `pb:<platsbankenId>` or `url:<sha1(canonical url)>` |
| `kind` | VARCHAR | `platsbanken`, `external`, or `none` |
| `target_url` | VARCHAR | API endpoint or canonical page |
| `source_url` | VARCHAR | Url actually fetched |
| `status` | VARCHAR | See below |
| `http_status` | INTEGER | Null when no request was made |
| `lang` | VARCHAR | From `<html lang>`, null for API documents |
| `headline` | VARCHAR | From the API response or JSON-LD |
| `employer_name` | VARCHAR | From the API response or JSON-LD |
| `application_url` | VARCHAR | Apply link; falls back to the ad page |
| `text` | VARCHAR | Full plain text |
| `text_html` | VARCHAR | Description HTML when available |
| `content_hash` | VARCHAR | MD5 of `text` |
| `fetched_at` | TIMESTAMP | UTC |
| `error` | VARCHAR | |

Statuses:

- `ok` — full text stored.
- `removed` — the API says the ad expired; only `brief_description` remains.
- `blocked` — robots.txt disallows the page, or robots was unavailable.
- `http_error` — non-2xx, timeout, oversized body, or unexpected content type.
- `empty` — extraction produced under 200 characters.
- `parse_error` — the API response was not valid JSON.
- `unsupported` — no crawlable link (client-rendered board with no alternate).

Resolution order: Platsbanken id in `url`, then a Platsbanken id in
`source_links`, then the ad's own page. `employer_url` is never a target; it is
a company landing page. Mirrored ads are verified by headline or employer
overlap and fall back to the ad's own page when the mirror is dead or
mismatched.

External `doc_key`s hash a canonical url: lowercase scheme and host, no fragment
or default port, `utm_*`/`ps`/`ref`/`source` removed, remaining parameters
sorted, trailing slash removed except on the root.

Extraction prefers the `JobPosting` JSON-LD description and falls back to a tag
strip of the page with `script`, `style`, `header`, `footer`, `nav` and `aside`
removed. `text` is normalized plain text; `text_html` keeps the description HTML
when the API or JSON-LD supplied it.

A document is fetched when it is missing, when its status is not `ok` or
`removed`, or when the ad's `canonical_hash` changed after the target was
recorded. `removed` is terminal until the ad changes. `--refresh` refetches
everything. `fulltext_fetches` is an append-only attempt log; `fulltext_robots`
caches robots.txt for 24 hours.

### `stage_runs`

| Column | Type |
| --- | --- |
| `stage` | VARCHAR |
| `run_date` | DATE |
| `status` | VARCHAR (`success`, `failed`) |
| `records_raw` | INTEGER |
| `inserted` | INTEGER |
| `updated` | INTEGER |
| `deleted` | INTEGER |
| `duration_ms` | BIGINT |
| `error` | VARCHAR |
| `started_at` | TIMESTAMP (UTC) |
| `finished_at` | TIMESTAMP (UTC) |

### `jobs_deduped`

`ads` deduplicated on `lower(trim(headline)), lower(trim(employer_name))`,
keeping the earliest `first_seen`. Lossless at rest; changeable at query time.
The key is crude until a dedicated dedupe stage exists.
