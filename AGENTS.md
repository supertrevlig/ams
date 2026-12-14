Agents must:

  - be direct.
  - never apologize.
  - avoid pleasantries, praise, filler, marketing jargon, and emoji.
  - ask for permission before writing, editing, deleting, or running anything that changes state.

## Project

Job ad pipeline over Arbetsförmedlingen's daily JobAd Links snapshot, run
locally. README.md holds usage and the published data contracts; read it before
changing a table or view.

- TypeScript on Node 26 (type stripping, no build). DuckDB via
  `@duckdb/node-api`, single file `data/jobad.duckdb`.
- Manual runs only: `node src/cli.ts <stage> [--date YYYY-MM-DD] [--dry-run]`.
  Dates are Europe/Stockholm. No scheduler, retry loop, lockfile, or backfill.
- Snapshot: `https://data.arbetsformedlingen.se/annonser/jobtechlinks/YYYY-MM-DD.tar.gz`,
  ~38 MB gz, member `jobtechdev/minio/arkiv/output.json` (~307 MB JSONL),
  published ~17:15 UTC. A 404 means "not published yet". Tarballs in `data/raw/`
  are kept. The search API is not a bulk feed; do not ingest through it.

## Architecture rules

- A stage is a folder with `index.ts` exporting `run(opts): Promise<StageReport>`.
  Adding a stage is one folder plus one line in `cli.ts`.
- Stages communicate only through published views (`ads`, `ad_events`).
  Downstream stages never read `ingest_*` tables.
- Each stage owns a table-name prefix and never writes outside it.
- No imports between stage folders. Shared code only through `db.ts` / `log.ts`;
  a helper used by one stage stays in that stage.
- One DuckDB file. Runs are manual and sequential.
- Stage SQL lives in the stage folder and may be rewritten. `migrations/` is
  append-only and numbered; never edit a migration that has run.
- Every stage returns a `StageReport`; the CLI prints the shared summary block.

## Implementation rules

- Relative imports end in `.ts`. Keep `erasableSyntaxOnly` clean: no enums,
  namespaces, or parameter properties. `strict`, `noEmit`.
- SQL does the load; the JSONL never enters V8 and is never parsed per record.
- `read_json` always uses explicit `columns`; a shape change must fail the load,
  not yield NULLs. Never `read_json_auto`.
- Downloads stream to `.part`, check content-length, hash while streaming, then
  rename atomically. The source publishes no checksum.
- DuckDB has no `normalize()`; use `lower`/`trim` (`strip_accents` for folding).
- Avoid row-wise `UPDATE` on wide tables: measured 563 s versus 3.3 s for a
  vectorized delete + insert rebuild.
- Session timezone is UTC. `current_timestamp` is transaction-start time; bind
  JS timestamps for `finished_at`.
- `data/` is gitignored. Never commit `.duckdb` files, tarballs, or extracted
  JSONL. Fixtures must be synthetic; commit no real ad text or personal data.
- Tests: `node --test`, colocated `*.test.ts`, fixtures under the stage.
- Verify with `npx tsc --noEmit` and `node --test` before declaring work done.

## Stage 1 semantics

- `ingest_ads` is current state, one row per ad `id`; `ingest_ad_events` is
  append-only (`inserted | updated | deleted`). `deleted` is the only expiry
  record, so keep events forever.
- `canonical_hash` covers tracked content: title, employer name/url, ad url,
  identifier, employment type, date posted, valid through, deadline, publish
  date, language, validity, SSYK, occupation JSON, description, source links,
  workplace addresses. It excludes source `firstSeen`/`hashsum` and enrichment
  JSON, so enrichment-only churn emits no events.
- Current state is rebuilt each run; `first_seen_snapshot` is preserved and
  `last_seen_snapshot` advances for every ad present.
- `stage_runs` records `success`/`failed`. Success makes reruns of that date
  skip before HEAD. Failure rolls back data, then commits a separate row.
  Dry runs write no row. Successful runs delete their extracted JSONL.
- `ssyk_lvl4` is text (leading zeros are significant). `occupation` and
  `text_enrichments_results` are JSON.
- `jobs_deduped` is lossless at rest, deduped on
  `lower(trim(headline)), lower(trim(employer_name))`; the key is crude until
  stage 2.
