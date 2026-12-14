# AMS — Swedish job ad pipeline

Local, multi-stage pipeline over the daily JobAd Links snapshot from
Arbetsförmedlingen. Stage 1 downloads the daily tarball, loads it into DuckDB,
and records day-over-day changes.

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

npx tsc --noEmit
node --test
```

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
- `brief_description` is truncated by the source; full text requires fetching
  `sourceLinks[].link`.
- `ssyk_lvl4` is a zero-padded string; leading zeros are significant.
- 867 of 41,532 records have no `application_deadline`; 5 have no employer name;
  19,136 have an empty `workplace_addresses`.
- `occupation` and `text_enrichments_results` are polymorphic JSON.
- The search API (`https://links.api.jobtechdev.se/joblinks`) is capped at 2,100
  rows per query and is not a bulk feed; do not ingest through it.
- The API and the archive use different shapes for the same fields; a normalizer
  is needed if both paths are ever used.

## Stages

| Stage | Command | Writes | Publishes |
| --- | --- | --- | --- |
| `ingest` | `node src/cli.ts ingest` | `ingest_ads`, `ingest_ad_events`, `stage_runs` | `ads`, `ad_events`, `jobs_deduped` |

Later stages must read `ads` / `ad_events`, never the `ingest_*` tables.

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
