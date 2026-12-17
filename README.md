# AMS — Swedish job ad pipeline

Local, multi-stage pipeline over the daily JobAd Links snapshot from
Arbetsförmedlingen. Stage 1 downloads the daily tarball, loads it into DuckDB,
and records day-over-day changes. Stage 2 resolves the full text of every ad.
Stage 3 assigns a canonical occupation from the JobTech Taxonomy and stores ad
embeddings. Stage 5 extracts requirement fields and catalog-backed skills. The
`search` command ranks live ads semantically and filters by location, skill and
requirements.

Data is CC0. Everything runs locally; there is no scheduler and no retry loop.

## Requirements

- Node 26 (runs TypeScript directly via type stripping, no build step)
- `tar`
- `npm install`
- `npm link` once in the repository to install the `ams` command
- Optional NVIDIA GPU with cuDNN 9 and CUDA/cuBLAS 13 for BGE-M3 embeddings.
  Without it, `AMS_EMBED_DEVICE=cpu` works at about 1.66 s/ad.

`npm link` symlinks the global `ams` binary to `src/cli.ts` in this checkout.
`node src/cli.ts ...` still works for development.

## Usage

```
ams ingest                     # today, Europe/Stockholm
ams ingest --date 2026-12-14
ams ingest --dry-run           # stage + delta, then roll back

ams fulltext                   # resolve outstanding full text
ams fulltext --limit 500       # bounded batch
ams fulltext --dry-run         # report only, no network
ams fulltext --refresh         # refetch unchanged documents

ams occupations                # taxonomy, assignments, embeddings
ams occupations --limit 500    # bounded assignment + embedding batch
ams occupations --dry-run      # report only, no model
ams occupations --refresh-taxonomy
ams occupations --refresh-embeddings

ams requirements                # requirements and skills
ams requirements --limit 500    # bounded batch
ams requirements --dry-run      # report only, no writes
ams requirements --refresh      # re-extract requirements
ams requirements --refresh-skills

ams search "utvecklare i Stockholm"
ams search "developer jobs in Stockholm" --limit 20
ams search "Stockholm"              # newest live ads in a municipality
ams search "utvecklare" --json
ams search "utvecklare" --explain
ams search "utvecklare" --skill Java --skill Python
ams search "lager" --entry-level --max-experience 0

ams list                        # live ads, newest first
ams list --limit 20 --offset 20
ams list --sort oldest
ams list --location Göteborg
ams list --skill Java --skill Python
ams list --include-expired
ams list --json
ams list --urls

ams show 5e4c2e89e89581a53e3d80c5e77660be
ams show 5e4c2e89e89581a53e3d80c5e77660be --json

ams update                     # advance one snapshot
ams update --date 2026-12-15   # first run on an empty database
ams update --dry-run
ams update --json

ams status                     # last ingest and database summary
ams status --json

npx tsc --noEmit
node --test
```

Ingest boundary tests use a local HTTP server and synthetic tarballs to cover
HEAD/GET failures, short downloads, hashes, missing archive members and
partial-file cleanup without downloading real snapshots.

### Evaluation checks

```
npm run typecheck:evaluation
npm run eval:check
npm run eval:check -- --gold
```

The explicit evaluation check is separate from `node --test`. Its default mode
uses only synthetic requirements, skill and occupation fixtures; it needs no
database, network access or model download. The separate TypeScript project
checks the scripts under `evaluation/`. With `--gold`, the check also reads the
local database at the resolved data root and existing LLM-annotated gold sets, runs the three
scorers, and checks the sample sizes and scorer gates. Scorer outputs go to a
temporary directory, not the published metrics or error files. The database is
opened read-only. Run `--gold` after updating the local pipeline data; it is
not part of routine CI or `node --test`.

The gold regression floors are: entry-level precision/recall **0.90/0.85**,
experience-required precision/recall **0.88/0.75**, named-skill
precision/recall **0.92/0.90** and status accuracy **0.65**, occupation-policy
accuracy **0.55**, and ambiguous-label accuracy **0.50**. These are tolerances
below the published measurements, not claims of human-verified accuracy.

Stage 2 is incremental and resumable. It processes ads that are new, changed,
or missing a document; rerunning it only retries documents that failed.
`--limit` caps API documents and crawled pages separately. Stage 1 must run
first.

The full-text stage separates read-only target selection from committed
unsupported resolutions, API document batches and crawl batches. Requirements
separates extraction from committed catalog, extraction batches and pruning;
occupations separates assignment from committed taxonomy, assignment batches,
concept vectors, ad-vector batches, validation and pruning. A failed run records
the error without rolling back earlier committed batches. Restart tests inject
failures after those boundaries and verify that a rerun resumes outstanding work.

Stage 3 is incremental too: assignments are rewritten when an ad's
`canonical_hash` or the taxonomy changes; embeddings when `canonical_hash` or
the model changes. Run it after `fulltext`. The first embedding backfill is the
slow step.

Stage 5 runs after `fulltext` and before `occupations`. Requirements and skills
are incremental independently: a skill catalog refresh does not rewrite
requirements, and an enrichment-only change re-extracts skills without rewriting
requirements. `--limit` caps the candidate set; `--refresh` forces
requirements, `--refresh-skills` forces skills. Every run writes a
`stage_runs` row.

A snapshot is published around 17:15 UTC. Before then the run exits 1 with
"not published yet". A date that already succeeded is skipped before the
download. Failed attempts are recorded but do not block a retry.

## Search

`search` is a read-only command, not a stage. It ranks live ads by cosine
similarity between a BGE-M3 query vector and `ad_embeddings`, with location as
a structured filter.

```
ams search "utvecklare i Stockholm"
ams search "developer jobs in Stockholm" --limit 20
ams search "utvecklare i Stockholm" --limit 10 --offset 10
ams search "utvecklare i Stockholm" --limit 10 --urls
ams search "sjuksköterska natt" --location Göteborg
ams search "Stockholm"              # newest ads in a municipality
ams search "utvecklare" --json
ams search "utvecklare" --explain
```

Query parsing: municipality and region names from `workplace_addresses` are
matched longest-phrase first and removed from the semantic text. `Gothenburg`,
`Sthlm`, `GBG`, `Skåne` and other aliases resolve. A bare name that is both a
municipality and a region resolves to the municipality (`Uppsala`), while
`Uppsala län` selects the region. One location per query; `--location`,
`--municipality` and `--region` override parsing.

Filters:

- Live ads only: `application_deadline` in the future, or no deadline and
  `valid_through` in the future. `--include-expired` keeps stale ads.
- `jobs_deduped` by default; `--no-dedupe` queries `ads`.
- With a location filter, ads without `workplace_addresses` are excluded.
  `--include-unknown-location` keeps them. There is no radius search: addresses
  have municipality and region, not coordinates.
- `--min-score` adds an optional cosine cutoff.
- `--skill NAME` requires at least one matching `ad_skills` row. Repeat for OR.
- `--entry-level` requires `entry_level=true` with confidence at least 0.7.
- `--max-experience N` keeps ads with no experience requirement or a known
  minimum at or below N.
- `--include-unknown-requirements` adds ads whose requirements are unknown:
  `requirements_stated=false` or no requirements row for `--entry-level`, and
  `experience_required IS NULL` for `--max-experience`.

Ads without an `ad_skills` row do not match `--skill`. Catalog gaps and
`--required-skill` are known limitations, not unknown flags.

Skill names are resolved through `skill_terms` by normalized exact match,
with a small alias map (`Go`/`Golang`, `JS`, `TS`, `Csharp`). A name that still
matches several active concepts lists the candidates and exits 2.

Ranking is cosine similarity, then `date_posted` descending, then id.
Similarity is relative, not calibrated; normal output hides scores unless
`--explain`.

`--limit N` sets the page size and `--offset N` skips the first N ranked
results. Ranks are global and the summary shows the range, for example
`11–20 shown`. Each invocation re-ranks the current database, so a snapshot
update between pages can shift results.

`--urls` prints one URL per result in rank order, using the apply-first policy
and the ad page as fallback, and skips results with neither. It is intended for
pipes and agents and cannot be combined with `--json` or `--explain`.

The occupation hint is the nearest active concept vector. It is shown at 0.55
and above, and between 0.55 and 0.65 only when at least two results carry that
concept. It never filters or reorders.

Links: text output shows one `link` row, using a valid `application_url`
normalized to http(s) when present and falling back to the ad page when it is
missing or invalid. JSON keeps both `url` and `application_url`. Scheme-less
source values such as `www.example.se` get `https://`; relative values resolve
against the page.

`--json` emits `{ query, candidates, hint, timings, results }`. The query
object includes `skills`, `entryLevel`, `maxExperience` and
`includeUnknownRequirements`. Each result has `rank`, `score`, `ad_id`,
`headline`, `employer_name`, `municipality`, `region`, `occupation`,
`employment_type`, `date_posted`, `deadline`, `url`, `snippet` and
`requirements`.

`requirements` is `{ required, preferred, optional }`. Each value is an array
of full requirement item values and skill labels, or `null` when requirements
are unknown (no `ad_requirements` row, or `requirements_stated=false`).
`required` combines `required_items` with `required` skills, `preferred`
combines `preferred_items` with `preferred` skills, and `optional` lists
`mentioned` skills. An empty array means extraction found nothing in that
category.

Each text result prints the ad id followed by one `qualifications` row ordered
required, then preferred, then optional, without category labels and without
duplicates. `unknown` means the JSON null above (any category unknown with no
values); `—` means an empty set. Values keep their full labels without
truncation and are printed one per row, with continuation rows aligned to the
value column. The `text` row prints the full extracted document text from
`ad_documents.text` without truncation, preserving original line breaks while
collapsing consecutive blank lines to at most one empty line and wrapping only
lines wider than 100 content characters. Each sentence-ending period starts a
new line (common abbreviations and decimals are not split); ads without full
text fall back to the truncated brief snippet. Use the id with `show` for
the full record.

Search opens the database read-only and writes no `stage_runs` row. The model
loads per invocation (a few seconds); `AMS_EMBED_DEVICE=cpu` works. Migration
006 publishes `occupation_concept_embeddings`; any write-open stage applies it.
Search tests include a migrated in-memory DuckDB integration case that seeds
stage-owned tables and queries the actual published views, alongside the
lightweight ranking tests.

## List

`list` is a read-only command, not a stage. It lists ads by posted date without
a query, query vector, embedding model, score or occupation hint.

```
ams list
ams list --limit 20 --offset 20
ams list --sort oldest
ams list --location Göteborg
ams list --skill Java --skill Python
ams list --include-expired
ams list --no-dedupe
ams list --json
ams list --urls
```

Defaults: live ads only, deduped with `jobs_deduped`, `date_posted` newest
first (`NULLS LAST`), tie-break `ad_id`, `--limit 10`, `--offset 0`.
`--include-expired` keeps ads past deadline or validity, `--no-dedupe` queries
`ads`, and `--sort newest|oldest` selects the posted-date direction.
`--location NAME` filters on `workplace_addresses` using the same gazetteer
resolution and aliases as `search`: a bare name resolves to a municipality
when one matches, regions accept `Skåne`/`Skåne län`, and ads with no workplace
address are excluded. `--skill NAME` is repeatable with OR semantics, resolved
through `skill_terms` exactly like `search`, including aliases and ambiguity
errors.

Text output prints a `list` metadata line, the candidate/range summary, and the
same per-ad block as `search` with global rank numbers and without score or
hint. `--json` emits `{ query, candidates, results }` where `query` carries
`sort`, `location`, `live`, `deduped`, `skills`, `limit` and `offset`, and each
result has the same fields as a search result (`score` is always `null`; the
JSON `snippet` and `requirements` fields keep their search shape). `--urls`
prints one apply-first URL per result in the same order.

## Show

`show <ad-id>` prints one ad from the published views: source metadata,
occupation assignment, requirements, skills, document status and the extracted
full text. The id is the `ads.id` printed by `search`.

```
ams show 5e4c2e89e89581a53e3d80c5e77660be
ams show 5e4c2e89e89581a53e3d80c5e77660be --json
```

`--json` emits `{ found, ad, occupation, document, requirements, skills }`.
Requirements include entry level and confidence, experience, education,
license, languages, items, evidence and flags. Skills are an array with
`skill_id`, `label`, `status`, `confidence`, `source` and parsed evidence.
Unknown ids exit 1. If
`ad_events` records a deletion, `show` names the snapshot and explains that
ad content is not retained. The command is read-only and writes no
`stage_runs` row.

## Agent usage

Data goes to stdout and logs go to stderr. `--json` is the stable machine
contract. `--urls` is a shortcut for a link list.

To open application URLs one at a time, let the agent list them and open each
with its own browser tool:

```
ams search "utvecklare i Stockholm" --limit 10 --urls
# open one url, wait for the user, then the next
```

When ad ids or the apply/ad distinction are needed:

```
ams search "utvecklare i Stockholm" --limit 10 --json
ams show <ad-id>
```

There is no `open` command; the CLI does not launch a browser.

## Update

`update` advances exactly one snapshot per run:

```
ams update
ams update --date 2026-12-15   # first run only
ams update --dry-run
ams update --json
```

It reads the latest successful ingest date from `stage_runs`, repairs full
text, requirements and occupations if they are older than that ingest, then
HEADs the next date. A 404 means "not available yet" and is not recorded as a
failed stage. If the file exists, it runs `ingest`, `fulltext`, `requirements`
and `occupations` for that date. It then HEADs the following date and reports
whether another snapshot is waiting.

On an empty database, pass `--date` once to bootstrap. With an existing
snapshot, `--date` is rejected. Run the command again to advance another day;
there is no scheduler.

## Status

`status` is read-only and reports the last successful ingest from
`stage_runs`: snapshot date, UTC finish time and age, update duration,
inserted/deleted counts, ads total, document status counts, requirement
coverage, entry-level count, ads with skills, occupation coverage, vector count
and the last successful fulltext/requirements/occupations runs.

```
database    /home/user/.local/share/ams/jobad.duckdb
snapshot    2026-12-16
ingested    2026-12-16 09:24 UTC  (1h ago)
update      11m 29s
delta       +2,508 inserted · 1,741 deleted
ads         42,702

fulltext     ok 42,668 · removed 6 · failed 7 · missing 21
             last success 2026-12-16 09:31 UTC
requirements 42,702 extracted (100.0%) · 2,471 entry level · 32,234 with skills
             last success 2026-12-16 12:58 UTC
occupations  42,549 assigned (99.6%) · 153 unresolved · 42,702 vectors
             last success 2026-12-16 09:36 UTC
```

The update duration runs from the latest ingest `started_at` to the latest
successful enrichment `finished_at`, and only when fulltext, requirements and
occupations all finished after the ingest. Until then it prints `pending`. It does not decide
whether the database is "behind"; you read the snapshot date. `--json` emits `database`, `now`, `ingest`, `last_attempt`, `ads`, `documents`,
`fulltext`, `requirements` and `occupations`. The default delta omits `updated`, which is
dominated by canonical-hash churn; JSON includes it. No new tracking is
needed: `stage_runs` already records the last ingested snapshot.

## Dataset

Daily snapshot URL:

```
https://data.arbetsformedlingen.se/annonser/jobtechlinks/YYYY-MM-DD.tar.gz
```

- ~38 MB gzipped; member `jobtechdev/minio/arkiv/output.json`, ~307 MB of JSONL.
- Licence CC0, no key or registration.
- The 2026-12-14 file had 41,532 records, all `isValid = true`, unique `id`s.
- Tarballs are kept in `<data>/raw/` (~14 GB/year); nothing deletes them today.
- The bucket-root `output.json` is stale (2023). Only the dated tarballs are current.

Properties that shape downstream work:

- `id` is per listing, not per job. About 13% of records are cross-board duplicates.
- `brief_description` is truncated by the source; the archive carries no full
  text. Stage 2 resolves it (see `ad_documents`).
- `ssyk_lvl4` is a zero-padded string; leading zeros are significant.
- 867 of 41,532 records have no `application_deadline`; 5 have no employer name;
  19,136 have an empty `workplace_addresses`.
- `occupation` and `text_enrichments_results` are polymorphic JSON.
- Ingest validates `id`, `firstSeen`, `isValid`, `brief_description`,
  `sourceLinks` (including link values), `workplace_addresses`, and the title,
  URL and posting date in `originalJobPosting` before rebuilding current state.
  Missing or malformed required fields roll back the snapshot; employer details,
  deadlines and occupation data may be absent.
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

## Taxonomy and skills

- Source: `https://taxonomy.api.jobtechdev.se/v1/taxonomy/graphql`, GET with a
  query parameter, no key.
- 4,150 occupation-name concepts: 2,027 active and 2,123 deprecated. 20,621
  terms (15,514 job titles, 705 alternative labels, 252 keywords), SSYK-4,
  ISCO-4, occupation field, `replaced_by` and `substituted_by`.
- Cached in DuckDB and refreshed after 30 days or with `--refresh-taxonomy`.
- Concept vectors are built in a temporary staging table; replacement of the
  published vectors and their refresh metadata is atomic. A failed batch keeps
  the previous vectors available for search and validation.
- 39,925 ads carry a taxonomy concept; 1,607 do not. `ads.ssyk_lvl4` is not a
  function of the concept (93% of concepts appear with multiple SSYK codes);
  SSYK is derived from the concept.
- Skills come from the taxonomy `skill` type: 7,084 concepts (6,784 active, 300
  deprecated) and 8,487 terms. The catalog is cached in `requirements_skill_*`
  and refreshed after 30 days or with `--refresh-skills`.

## Requirements and skills extraction

The `requirements` stage runs after full text and before occupations. It reads
`ads.headline`, `ads.brief_description` and `ad_documents.text`, caps text at
100,000 characters and flags `truncated_text`. The text revision is MD5 over
`text_hash` and the document `content_hash`, so requirements refresh on text
changes or extractor version changes, not on date, JSON-key or link-order
churn. Skill catalog changes re-extract skills only. Skills additionally track
a separate MD5 of `text_enrichments_results`, so enrichment-only changes refresh
skills but not requirements.

Required headings include `krav`, `kvalifikationer`, `din profil`, `vi söker`,
`du har` and `requirements`; preferred headings include `meriterande`,
`önskvärt` and `det är ett plus`. Sentence cues override headings; neutral
context is flagged `context_unclear`.

Experience accepts `minst N år`, `N-M år`, `N+ år` and `N år erfarenhet`.
Generic `erfarenhet` counts only with an applicant cue or a required/preferred section;
English and vague-year forms (`several`, `flera`, `några års erfarenhet`) are
supported. Generic matches keep `experience_required` but store the qualified
phrase from the evidence (`erfarenhet av produktanalys`, `experience from
product analysis`) instead of the bare word; a mention with no usable
qualifier emits no item. Negations such as `ingen erfarenhet`, `inga
förkunskaper` and `tidigare erfarenhet är inget krav` set the field false.
`junior`, `nyexaminerad` and `trainee` are flags, not proof of entry level.

Education maps to `none`, `primary`, `secondary`, `postsecondary` or `degree`.
`gymnasieexamen` is secondary and keeps a credential item. `körkort`,
`truckkort`, `svetslicens`, `legitimation` and `certifiering` are
license/certification. Languages are stored but not filtered in v1. "Not
stated" differs from "none": `requirements_stated=false` means unknown, never
satisfied by a filter without `--include-unknown-requirements`.

Skills use the taxonomy `skill` catalog with longest normalized matching.
`C`, `C++`, `C#`, `.NET`, `Node.js` and `React.js` preserve punctuation;
`Java` never matches inside `JavaScript`; slash and hyphen variants
(`c/c++`, `c#-utveckling`) are split; `javascript:void(0)` and URLs are
stripped. Ambiguous `Go`, `R`, `C`, `Spring`, `React` and `Node` need context.
Status is `required`, `preferred` or `mentioned`; the strongest occurrence
wins. Enrichment adds catalog concepts missed by the lexicon with
`source='enrichment'` and confidence 0.5–0.95; the lexicon wins.

The catalog cache lives in `requirements_meta` under `skills_fetched_at` and
`skills_catalog_hash`, refreshes after 30 days or with `--refresh-skills`, and
re-extracts skills only when the hash changes. Current versions are
`requirements-6` and `skills-4`. `requirements_skill_state` distinguishes
"extracted, zero skills" from "not extracted" and stores the enrichment hash.

Limits: extraction is catalog-bound, so unknown vendor tools are missed;
ambiguous context is heuristic; enrichment is model output; and skill status
accuracy is the weakest measured part. There are no proficiency levels beyond
the three statuses and no embedding second opinion for skills. `--skill` is a
hard filter, not a ranking boost, and `--required-skill` is not available yet.

## Stages

| Stage | Command | Writes | Publishes |
| --- | --- | --- | --- |
| `ingest` | `ams ingest` | `ingest_ads`, `ingest_ad_events`, `stage_runs` | `ads`, `ad_events`, `jobs_deduped` |
| `fulltext` | `ams fulltext` | `fulltext_*`, `stage_runs` | `ad_documents` |
| `occupations` | `ams occupations` | `occupations_*`, `stage_runs` | `ad_occupations`, `occupation_concepts`, `occupation_terms`, `ad_embeddings` |
| `requirements` | `ams requirements` | `requirements_*`, `stage_runs` | `ad_requirements`, `ad_skills`, `skill_concepts`, `skill_terms` |

Later stages read the published views (`ads`, `ad_events`, `ad_documents`,
`ad_occupations`, `occupation_concepts`, `occupation_terms`, `ad_embeddings`,
`occupation_concept_embeddings`, `ad_requirements`, `ad_skills`,
`skill_concepts`, `skill_terms`), never the `ingest_*`, `fulltext_*`,
`occupations_*` or `requirements_*` tables.

`search`, `list`, `show` and `status` are read-only commands, not stages.
`update` is a command that calls the four stages in order; it writes only
through them. `ams search "<query>"`, `ams list`, `ams show <ad-id>` and
`ams status` write nothing and read the published views only.

## Data contracts

The database is a single DuckDB file at `<data>/jobad.duckdb`, where `<data>`
is `$AMS_DATA_DIR` if set, else `$XDG_DATA_HOME/ams` (default
`~/.local/share/ams`). Raw tarballs live in `<data>/raw/`, temporary files in
`<data>/tmp/` and the model cache in `<data>/models/`. The old repository-local
`data/` directory is gitignored and no longer used by default. Migrations live in `migrations/`,
are numbered, and are never edited after they run. Migration 009 adds the
requirements and skills tables/views; migration 010 adds
`requirements_skill_state`; migration 011 adds its enrichment hash, causing
existing skill rows to refresh on the next requirements run. Migration 012 adds
`fulltext_unsupported` for terminal no-link resolutions and exposes them in
`ad_documents`.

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
| `text_hash` | VARCHAR | MD5 of headline and brief |
| `resolution_hash` | VARCHAR | MD5 of text, employer, url and sorted source links |
| `first_seen_snapshot` | DATE | First snapshot that contained the ad |
| `last_seen_snapshot` | DATE | Latest snapshot that contained the ad |

`canonical_hash` is an MD5 over headline, employer name/url, ad url, identifier,
employment type, date posted, valid through, application deadline,
`published_at`, language, validity, SSYK, occupation JSON, description, source
links, and workplace addresses. It deliberately excludes source
`firstSeen`/`hashsum` and `text_enrichments_results`, so enrichment-only changes
emit no event. It is order-sensitive: the source reorders `relevantOccupation`
and `sourceLinks`, so it can change daily even when the ad text is identical.
It drives `ad_events` only.

`text_hash` is MD5 over headline and `brief_description`. `resolution_hash`
adds employer name, ad url and the sorted source links. Stage 2 refetches on
`resolution_hash`. Stage 3 assignments use `text_hash`, the document content
hash and the source concept; embeddings use the headline and the document
content hash, or the brief when there is no document. Date, JSON-key-order and
link-order churn therefore does not refetch or re-embed.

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
| `application_url` | VARCHAR | Normalized http(s); display falls back to the ad page |
| `text` | VARCHAR | Full plain text |
| `text_html` | VARCHAR | Description HTML when available |
| `content_hash` | VARCHAR | MD5 of `text` |
| `fetched_at` | TIMESTAMP | UTC |
| `error` | VARCHAR | |

Statuses:

- `ok` — full text stored.
- `removed` — the API marks the ad removed or returns 404; only
  `brief_description` remains.
- `blocked` — robots.txt disallows the page, or robots was unavailable.
- `http_error` — non-2xx, timeout, oversized body, or unexpected content type.
- `empty` — API description or crawled page produced under 200 plain-text
  characters; it is retried on later runs.
- `parse_error` — the API response was not valid JSON.
- `unsupported` — no crawlable link (client-rendered board with no alternate),
  recorded per ad until its `resolution_hash` changes.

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
`removed`, or when the ad's `resolution_hash` changed after the target was
recorded. `removed` is terminal until the resolution hash changes. `--refresh`
refetches everything and rechecks unsupported ads. `fulltext_fetches` is an
append-only attempt log;
`fulltext_robots` caches robots.txt for 24 hours.

### `ad_occupations` (view over `occupations_*`)

One row per live ad. `concept_id IS NULL` means unresolved.

| Column | Type | Notes |
| --- | --- | --- |
| `ad_id` | VARCHAR | `ads.id` |
| `source_concept_id` | VARCHAR | Raw `occupation.occupationalCategory.codeValue` |
| `concept_id` | VARCHAR | Active taxonomy occupation-name |
| `occupation_name` | VARCHAR | Preferred label |
| `ssyk_lvl4` | VARCHAR | Derived from the concept |
| `ssyk_label` | VARCHAR | |
| `isco_lvl4` | VARCHAR | Derived from the concept |
| `isco_label` | VARCHAR | |
| `occupation_field` | VARCHAR | |
| `method` | VARCHAR | See below |
| `confidence` | DOUBLE | 0–1 |
| `flags` | VARCHAR[] | See below |
| `assigned_at` | TIMESTAMP | UTC |

Methods:

- `source` — active source concept, confidence 1.
- `source_remapped` — deprecated source mapped forward, confidence 0.8–0.9.
- `label` — lexicon match, provisional (`label_unverified`).
- `embedding` — kNN assignment, confidence is the cosine score.
- `unresolved` — no concept.

Flags: `deprecated_remapped`, `ambiguous_replacement`, `unknown_source`,
`no_source_concept`, `label_unverified`, `label_ambiguous`,
`embedding_ambiguous`, `low_similarity`, `enrichment_conflict`, `unresolved`.

Rules:

- Source concepts are trusted and never overridden; deprecated concepts follow
  `replaced_by`, then a single `substituted_by`. Several substitutions keep the
  deprecated concept and flag it. SSYK, ISCO and field come from the taxonomy,
  never from `ads.ssyk_lvl4`.
- Ads without a source concept use the source name, headline, then the first
  2,000 characters of `ad_documents.text`. Single-word job titles and comma
  qualifiers are not used for containment.
- Embedding thresholds: low similarity 0.45, high 0.65, validate 0.62, margin
  0.04. A label is validated when the assigned concept is the embedding top-1
  at 0.62 with a 0.04 margin. A different top-1 overrides a label only at 0.65,
  a 0.04 margin, and source similarity below 0.45.
- Ambiguous labels are not kept: the embedding top-1 is used when its score is
  at least 0.5, otherwise unresolved. The gold set measured 13% for the kept
  label and 56.5% for the embedding.
- `enrichment_conflict` is checked only on provisional assignments, only at a
  prediction of at least 0.5, and across occupation fields (SSYK major group as
  fallback).
- After validation the stage deletes assignments and vectors whose `ad_id` is
  no longer in `ads`, so deleted ads leave no rows behind.

### `occupation_concepts` and `occupation_terms`

`occupation_concepts` has one row per taxonomy occupation-name: `concept_id`,
`preferred_label`, `definition`, `deprecated`, `replaced_by`, `ssyk_lvl4`,
`ssyk_label`, `isco_lvl4`, `isco_label`, `occupation_field`,
`occupation_field_id`. Deprecated concepts are included.

`occupation_terms` has `concept_id`, `term`, `kind` (`preferred`,
`alternative`, `job_title`, `keyword`) and `normalized`.

### `ad_requirements` (view over `requirements_extractions`)

One row per live ad after a requirements run.

| Column | Type | Notes |
| --- | --- | --- |
| `ad_id` | VARCHAR | `ads.id` |
| `requirements_stated` | BOOLEAN | |
| `entry_level` | BOOLEAN | Strict policy: explicit no-experience or no-education and no blocking item |
| `entry_level_confidence` | DOUBLE | 0.9 when true, 0 when false |
| `experience_required` | BOOLEAN | Nullable |
| `experience_min_years` | INTEGER | Nullable |
| `experience_max_years` | INTEGER | Nullable |
| `education_level` | VARCHAR | `none`, `primary`, `secondary`, `postsecondary`, `degree`, or null |
| `education_required` | BOOLEAN | Nullable |
| `license_required` | BOOLEAN | Nullable |
| `license_codes` | VARCHAR[] | Driving license codes |
| `languages` | JSON | `{language, level, required, evidence}` |
| `certifications` | VARCHAR[] | |
| `required_items` | JSON | `{category, value, evidence, section, confidence}` |
| `preferred_items` | JSON | Same shape |
| `evidence` | JSON | `{text, section, category, confidence}` |
| `method` | VARCHAR | `rule` |
| `confidence` | DOUBLE | Nullable |
| `flags` | VARCHAR[] | |
| `extracted_at` | TIMESTAMP | UTC |

Entry level requires an explicit no-experience phrase or an explicit
no-education phrase, no required degree, license or certification, and no
blocking required item. A required language does not cancel entry level.
Credentials such as `Socionomexamen`, `Gymnasieutbildning` and
`Lärarlegitimation` are kept as `credential` items rather than skills.

### `ad_skills` (view over `requirements_skills` and `skill_concepts`)

| Column | Type | Notes |
| --- | --- | --- |
| `ad_id` | VARCHAR | `ads.id` |
| `skill_id` | VARCHAR | Taxonomy skill concept |
| `skill_label` | VARCHAR | Preferred label |
| `status` | VARCHAR | `required`, `preferred`, `mentioned` |
| `confidence` | DOUBLE | |
| `source` | VARCHAR | `lexicon` or `enrichment` |
| `evidence` | JSON | `{text, section}` |
| `extracted_at` | TIMESTAMP | UTC |

### `skill_concepts` and `skill_terms`

`skill_concepts` has `concept_id`, `preferred_label`, `definition`,
`deprecated` and `replaced_by`. `skill_terms` has `concept_id`, `term`, `kind`
(`preferred`, `alternative`) and `normalized`. Both include deprecated
concepts; the stage filters them.

### `ad_embeddings` (view over `occupations_embeddings`)

| Column | Type | Notes |
| --- | --- | --- |
| `ad_id` | VARCHAR | `ads.id` |
| `model` | VARCHAR | `Xenova/bge-m3` |
| `text_hash` | VARCHAR | MD5 of the text, provenance only |
| `vector` | FLOAT[] | 1024 dimensions, unit length |
| `created_at` | TIMESTAMP | UTC |

Embeddings use `Xenova/bge-m3`, CLS pooling, 1024 dimensions, fp16 on CUDA,
batch 8, 3,000 characters. `AMS_EMBED_DEVICE=cpu` falls back to q8 CPU. The
model is stored per vector, so changing it re-embeds. Increments use the
internal `source_hash`, an MD5 of the headline and the document content hash
(or the brief when there is no document). Text is never hashed in SQL because
DuckDB counts a leading UTF-8 BOM and the Node client strips it; the document
hash comes from stage 2. The 2026-12-15 backfill took 66 minutes for 41,532 ads
and 2,027 concepts on the RTX 2060.

### `occupation_concept_embeddings` (view over `occupations_concept_embeddings`)

| Column | Type | Notes |
| --- | --- | --- |
| `concept_id` | VARCHAR | Active taxonomy concept |
| `model` | VARCHAR | `Xenova/bge-m3` |
| `vector` | FLOAT[] | 1024 dimensions, unit length |
| `created_at` | TIMESTAMP | UTC |

The 2,027 active concept vectors. Search uses them only for the occupation
hint; they never filter results.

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
keeping the earliest `first_seen`, then the smallest `id` to make the choice
deterministic. Lossless at rest; changeable at query time. The key is crude
until a dedicated dedupe stage exists.

## Requirements and skills coverage (2026-12-16)

- 42,702 requirements rows (100%): 39,591 with stated requirements, 2,471
  entry level.
- 87,673 skill rows across 32,234 ads: 32,923 required, 8,266 preferred,
  46,484 mentioned.
- Requirements gold set: 300 ads (100 explicit no-requirement, 100 explicit
  requirement, 100 no requirement section). Entry-level precision 0.967 and
  recall 0.937; experience-required precision 0.935 and recall 0.800; no
  entry-level with a required license or degree. Education-level exact 0.557,
  experience min-years exact 0.896, license-code exact 0.759.
- Skills gold set: 250 ads (50 Java, 50 Python, 50 C/C++/C#, 50 frontend, 25
  ambiguous Go/Scala/Kotlin, 25 Docker). Named-skill precision 0.967 and
  recall 0.956; ambiguous-skill precision 1.0 and recall 1.0; status exact
  0.713. Java 1.0/0.98, Python 0.939/0.979, C-family 1.0/1.0, frontend
  0.906/0.829.
- Requirements gates: entry-level precision >= 0.80 and recall >= 0.50,
  experience-required precision >= 0.85, no entry-level with a required
  license or degree. Skills gates: named precision >= 0.90 and recall >= 0.70,
  ambiguous precision >= 0.80. All pass.
- Both gold sets are LLM-annotated error analyses, not human ground truth.
  Status accuracy is 0.713, the weakest measured part. Artifacts live in
  `evaluation/`: sanitized samples, gold TSVs, metrics and the sample/score
  scripts. Ad text is read from the database, never committed.
- After a full run every live ad has a requirements row and a skill-state row.
  An idempotent rerun reports 0 candidates.

## Occupation coverage and evaluation (2026-12-15)

- 41,371 ads assigned (99.6%): 28,666 source, 11,259 remapped, 853 label,
  593 embedding; 161 unresolved. All assigned ads have a taxonomy SSYK.
- Review set 1,865 (4.5%): 1,129 `low_similarity`, 725 `label_unverified`,
  719 `embedding_ambiguous`, 161 unresolved, 79 `enrichment_conflict`.
- Gold set: 300 ads, five independent LLM annotation passes over candidate
  lists, 282 scorable, 14 `none`, 4 `unresolved`. It is model-annotated, not
  human-annotated; treat it as a strong error analysis, not ground truth.
- Artifacts: `evaluation/occupations-gold.tsv` (ids and taxonomy labels only),
  `evaluation/occupations-sample.json` (sanitized metadata, no ad text),
  `evaluation/occupations-metrics.json`, and the sample/score scripts.

| Stratum | n | Source | Enrichment | kNN | Before | After |
| --- | --- | --- | --- | --- | --- | --- |
| source random | 99 | 78.8% | 53.5% | 59.6% | 78.8% | 78.8% |
| source low | 46 | 34.8% | 28.3% | 28.3% | 34.8% | 34.8% |
| label random | 68 | — | 50.0% | 58.8% | 52.9% | 52.9% |
| label ambiguous | 23 | — | 34.8% | 56.5% | 13.0% | 56.5% |
| unresolved | 21 | — | 47.6% | 52.4% | 0% | 0% |
| embedding | 25 | — | 36.0% | 88.0% | 88.0% | 88.0% |
| overall | 282 | 33.3% | 45.0% | 56.0% | 55.0% | 58.5% |

The sample is stratified, so the overall is not the corpus rate; source random
78.8% is the best estimate for trusted source ads. The +5 point target over the
best baseline was not met (58.5% vs 56.0% kNN). The remaining weakness is the
unverified lexicon matcher, not the embeddings.
