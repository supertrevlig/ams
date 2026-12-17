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
  `@duckdb/node-api`, single file `<data>/jobad.duckdb`. The data root is
  `AMS_DATA_DIR`, else `$XDG_DATA_HOME/ams`, else `~/.local/share/ams`.
- Installed with `npm link` as `ams`; `node src/cli.ts` remains the development
  form. Manual runs only: `ams <stage> [--date YYYY-MM-DD] [--dry-run]`.
  `fulltext` takes `--limit N`/`--refresh`; `occupations` takes `--limit N`,
  `--refresh-taxonomy` and `--refresh-embeddings`; `requirements` takes
  `--limit N`, `--refresh` and `--refresh-skills`. `search "<query>"`,
  `list`, `show <ad-id>` and `status` are read-only commands; `update` advances one
  snapshot through the stages. They have their own flags, not stages. Dates are
  Europe/Stockholm.
  No scheduler, retry loop, lockfile, or historical snapshot backfill.
- Snapshot: `https://data.arbetsformedlingen.se/annonser/jobtechlinks/YYYY-MM-DD.tar.gz`,
  ~38 MB gz, member `jobtechdev/minio/arkiv/output.json` (~307 MB JSONL),
  published ~17:15 UTC. A 404 means "not published yet". Tarballs in
  `<data>/raw/` are kept. No bulk dataset ingestion through the search APIs. Full text uses
  the per-ad endpoint `https://jobsearch.api.jobtechdev.se/ad/<id>`, one ad per
  request.

## Architecture rules

- A stage is a folder with `index.ts` exporting `run(opts): Promise<StageReport>`.
  Adding a stage is one folder plus one line in `cli.ts`.
- Stages communicate only through published views (`ads`, `ad_events`,
  `ad_documents`, `ad_occupations`, `occupation_concepts`, `occupation_terms`,
  `ad_embeddings`, `ad_requirements`, `ad_skills`, `skill_concepts`,
  `skill_terms`). Downstream stages never read `ingest_*`, `fulltext_*`,
  `occupations_*` or `requirements_*` tables.
- Each stage owns a table-name prefix and never writes outside it.
- No imports between stage folders. Shared code only through `db.ts`, `log.ts`,
  `embedding.ts`, `url.ts` and `paths.ts`; a helper used by one stage stays in that stage.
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
- Never hash document text in SQL for incremental checks: DuckDB counts a
  leading UTF-8 BOM and the Node client strips it. Use `ads.text_hash`,
  `ads.resolution_hash` and stage 2's `content_hash`; `ads.canonical_hash` is
  for change events only.
- Embeddings use BGE-M3 through `@huggingface/transformers`, 1024 dimensions,
  fp16 on CUDA (`AMS_EMBED_DEVICE=cpu` fallback). Model cache lives in
  `<data>/models`; the model name is stored per vector, so changing it re-embeds.
- Resolve database, raw, tmp and model paths through `src/paths.ts`; never
  hardcode `data/` or `process.cwd()`. `data/` remains gitignored if
  `AMS_DATA_DIR` points there. Never commit `.duckdb` files, tarballs, or
  extracted JSONL. Fixtures must be synthetic; commit no real ad text or
  personal data.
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
  JSON, so enrichment-only churn emits no events. It is order-sensitive and can
  change daily when the source reorders `relevantOccupation` or `sourceLinks`;
  never use it to decide refetch or re-embed.
- `text_hash` covers headline and brief. `resolution_hash` adds employer name,
  ad url and sorted source links. Both are stable against source key order and
  link order.
- Current state is rebuilt each run; `first_seen_snapshot` is preserved and
  `last_seen_snapshot` advances for every ad present.
- `stage_runs` records `success`/`failed`. Success makes reruns of that date
  skip before HEAD. Failure rolls back data, then commits a separate row.
  Dry runs write no row. Successful runs delete their extracted JSONL.
- `ssyk_lvl4` is text (leading zeros are significant). `occupation` and
  `text_enrichments_results` are JSON.
- `jobs_deduped` is lossless at rest, deduped on
  `lower(trim(headline)), lower(trim(employer_name))`, keeping the earliest
  `first_seen` and breaking ties by `id`; the key is crude until a dedicated
  dedupe stage exists.

## Stage 2 semantics

- `fulltext` resolves one document per ad. `fulltext_targets`,
  `fulltext_documents`, `fulltext_fetches`, and `fulltext_robots` are
  stage-owned; downstream reads `ad_documents`.
- Resolution order: Platsbanken id in `url`, then a Platsbanken id in
  `source_links` (mirror), then the ad's own page. `employer_url` is never a
  target; it is a company landing page.
- Doc keys are `pb:<platsbankenId>` or `url:<sha1(canonical url)>`. Mirrored ads
  share one document and one request.
- Platsbanken text comes from the per-ad JobSearch endpoint. Never ingest a
  dataset through the search API; one ad per request is the sanctioned use.
  Lookups run 4 concurrent and retry 429/5xx with backoff; a 404 is permanent.
- External doc keys hash a canonical url: lowercase scheme and host, no fragment
  or default port, `utm_*`/`ps`/`ref`/`source` removed, remaining parameters
  sorted, trailing slash removed except on the root. `canonicalUrl` is the single
  implementation.
- Mirrors are trusted only when the fetched headline or employer overlaps the
  archive ad (4+ normalized characters). A dead or mismatched mirror falls back
  to the ad's own url.
- Extraction prefers the schema.org `JobPosting` JSON-LD description, then a tag
  strip with `script`, `style`, `header`, `footer`, `nav` and `aside` removed.
  `text` is plain text; `text_html` keeps the description HTML. Extraction is
  dependency-free; do not add a DOM or readability library without a decision.
- The raw API response is kept in `fulltext_documents.document_json`; later
  stages can expose fields without refetching.
- `application_url` is normalized to http(s): trim, scheme-less domain values
  get `https://`, relative values resolve against the page, other schemes are
  dropped.
- The crawler honors robots.txt (24 h cache in `fulltext_robots`), serializes
  per host with at least one second between requests, retries 429/5xx, and caps
  bodies at 5 MB. `saljpoolen.se` and `intenso.se` are client-rendered and are
  recorded as `unsupported`; no headless browser.
- Statuses: `ok | removed | blocked | http_error | empty | parse_error |
  unsupported`. `removed` is terminal until the ad's `resolution_hash` changes.
  `empty` means under 200 extracted characters.
- Refetch when a document is missing, not `ok`/`removed`, or the ad's
  `resolution_hash` changed after the target was written. `--refresh` overrides.
  `--limit` caps API documents and crawled pages separately.
- Stage 2 is idempotent and resumable; it writes a `stage_runs` row per run and
  has no skip-by-date logic. Failures are per document, not per run.

## Stage 3 semantics

- `occupations` resolves one canonical occupation per ad. `occupations_*` are
  stage-owned; downstream reads `ad_occupations`, `occupation_concepts`,
  `occupation_terms` and `ad_embeddings`.
- Source concept (`occupation.occupationalCategory.codeValue`) is normalized:
  active as-is; deprecated via `replaced_by`, then a single `substituted_by`;
  several substitutions keep the deprecated concept and flag
  `ambiguous_replacement`. Never use `ads.ssyk_lvl4`; SSYK, ISCO and occupation
  field come from the taxonomy concept.
- Ads without a source concept use the source name, then the headline, then the
  first 2,000 characters of `ad_documents.text`. Labels are normalized; slash
  variants are split; single-word job titles and comma qualifiers are not used
  for containment. Every label assignment starts `label_unverified`.
- Embedding kNN is the second opinion. Similarity is ad-to-assigned-concept.
  Low 0.45, high 0.65, validate 0.62, margin 0.04. Source concepts are never
  overridden, only flagged. Labels validate when the assigned concept is top-1
  at 0.62 with a 0.04 margin; a different top-1 overrides only at 0.65, a 0.04
  margin, and source similarity below 0.45.
- Ambiguous labels are not kept: use the embedding top-1 at a score of at least
  0.5, otherwise unresolved. The gold set measured 13% for the kept label and
  56.5% for the embedding; do not revert.
- `enrichment_conflict` applies only to provisional assignments, at a prediction
  of at least 0.5, and across occupation fields (SSYK major group fallback).
  A raw SSYK-4 comparison flagged 11,125 mostly synonymous ads.
- Embeddings: `Xenova/bge-m3`, CLS, 1024 dimensions, fp16 on CUDA, batch 8,
  3,000 characters. `FLOAT[]` columns. Increments use a revision of the headline
  plus the document `content_hash` (or the brief when there is no document);
  `text_hash` is provenance only.
- The stage is idempotent: assignments rewrite when `text_hash`, document
  content, the source concept or the taxonomy changes; embeddings when the
  headline, document content or the model changes. Date, JSON-key-order and
  link-order churn does neither.
- After validation the stage deletes `occupations_assignments` and
  `occupations_embeddings` rows whose `ad_id` is no longer in `ads`.
  `--limit` caps the assignment candidate set and the embedding phase;
  `--refresh-taxonomy` and `--refresh-embeddings` force work. Every run writes a
  `stage_runs` row.
- The 300-ad gold set in `evaluation/` is LLM-annotated, not human. Treat it as
  an error analysis, not ground truth; metrics are in README.

## Requirements and skills semantics

- `requirements` resolves one requirements row and zero or more skill rows per
  ad. `requirements_*` are stage-owned; downstream reads `ad_requirements`,
  `ad_skills`, `skill_concepts` and `skill_terms`.
- Requirements are rule-based: experience, education, credentials, license,
  languages, certification, entry level and evidence. No runtime LLM.
- Inputs are headline, brief and `ad_documents.text`, capped at 100,000
  characters and flagged `truncated_text`. The text revision is
  `md5(coalesce(a.text_hash, '') || chr(31) || coalesce(d.content_hash, ''))`.
- Segmentation splits lines and sentences. Required headings include `krav`,
  `kvalifikationer`, `din profil`, `vi söker`, `du har` and `requirements`;
  preferred headings include `meriterande`, `önskvärt` and `det är ett plus`.
  Sentence cues override headings; neutral context gets `context_unclear` and
  lower confidence.
- Experience: numeric forms `minst N år`, `N-M år`, `N+ år` and `N år
  erfarenhet`. Generic `erfarenhet`/`erfaren` counts only with an applicant cue
  or a required section. Generic matches keep `experience_required` but store
  the qualified phrase from the evidence (`erfarenhet av produktanalys`,
  `experience from product analysis`); no bare `erfarenhet` item is emitted,
  and a mention with no usable qualifier emits no item. English and vague-year
  forms (`several`, `flera`, `några års erfarenhet`) are supported. Negations
  set false: `ingen erfarenhet`, `inga förkunskaper`, `tidigare erfarenhet är
  inget krav`. `junior`, `nyexaminerad` and `trainee` are flags, not proof.
- Education maps to `none`, `primary`, `secondary`, `postsecondary` or
  `degree`; `gymnasieexamen` is secondary and keeps a credential item.
  `körkort`, `truckkort`, `svetslicens`, `legitimation` and `certifiering` are
  license/certification. Languages are stored; they do not filter in v1 and do
  not cancel entry level.
- Required/preferred sections and cues decide items; negation produces an
  explicit absence. No requirement, preferred item or no-requirement phrase
  means `requirements_stated=false`, not "none".
- Entry level requires an explicit no-experience or no-education phrase, no
  required education/license/certification, and no blocking required item. A
  required language does not cancel entry level. `junior` or `vi utbildar dig`
  alone is only a flag.
- Credentials (`*examen`, `*utbildning`, `Lärarlegitimation`) are hard
  requirements. They are excluded from `ad_skills` and kept as `credential`
  items in `ad_requirements.required_items`.
- Skills use the JobTech Taxonomy `skill` type, never open-ended extraction.
  The catalog is cached in DuckDB and refreshed after 30 days or with
  `--refresh-skills`. Blocked concepts: employment terms/benefits, generic
  words, broad care/work contexts and ambiguous acronyms. Broad work
  descriptions stay searchable but are forced to `mentioned`.
- Longest normalized match wins, preserving `C`, `C++`, `C#`, `.NET`,
  `Node.js` and `React.js`; `Java` must not match inside `JavaScript`.
  Slash and hyphen variants (`c/c++`, `c#-utveckling`) are split;
  `javascript:void(0)` and URLs are stripped before matching.
- Ambiguous `Go`, `R`, `C`, `Spring`, `React` and `Node` need context. React
  also accepts capitalized `React` under a required/preferred heading or with a
  frontend/JS/TS cue. A small alias map covers `Go`/`Golang`, `JS`, `TS`,
  `Javascript`, `Csharp`, `Javautveckling` and `Pythonprogrammering`; this is
  controlled, not open-ended.
- Enrichment adds catalog concepts not found by the lexicon with
  `source='enrichment'` and confidence 0.5–0.95. The lexicon wins and
  enrichment never lowers a status. Status is required under a required
  section/cue, preferred under `meriterande`/`önskvärt`/`plus`, otherwise
  mentioned; the strongest status wins. Evidence keeps sentence and section.
- `requirements_meta` stores `skills_fetched_at` and `skills_catalog_hash`.
  The catalog refreshes after 30 days or `--refresh-skills`; a changed hash
  re-extracts skills only.
- The per-ad `requirements_skill_state` row distinguishes "extracted, zero
  skills" from "not extracted". Requirements and skills are invalidated
  independently by `source_hash` (text revision), `extractor_version` and, for
  skills, the catalog hash. Versions are `requirements-6` and `skills-4`.
- Batches hold 500 ads, write NDJSON through `read_json`, delete and insert per
  batch, and prune rows for ads no longer in `ads`. NDJSON rows carry
  `languages`, items and evidence as parsed values, never pre-stringified, so
  `read_json` stores real arrays and objects. Every run writes a `stage_runs`
  row.
- The 300-ad requirements and 250-ad skills gold sets in `evaluation/` are
  LLM-annotated error analyses, not ground truth; metrics are in README.
- Catalog-bound extraction misses unknown vendor tools. Ambiguous context is
  heuristic, enrichment is model output, and skill status accuracy (0.713) is
  the weakest measured part.

## Search semantics

- `search` is a read-only command (`ams search "<query>"`), not a
  stage: no `stage_runs` row, no writes, database opened read-only.
- It reads only published views, including `occupation_concept_embeddings`.
- Location is a structured filter on `workplace_addresses`, never part of the
  query vector. Municipality and region names are parsed from the query and
  removed from the semantic text. Ads with no address are excluded under a
  location filter unless `--include-unknown-location` is set. No radius search.
- Query embedding uses BGE-M3 with the same model and pooling as stage 3.
  Refuse to run when stored ad or concept vectors use another model.
- Live ads: drop a passed `application_deadline`, or a passed `valid_through`
  when there is no deadline. `--include-expired` keeps them.
- Ranking is cosine, then `date_posted` descending, then id. No recency boost.
- Text output hides scores unless `--explain`; JSON always carries them.
- Text output prints one `qualifications` row per ad listing required, then
  preferred, then optional values without category labels (deduped, `unknown`
  when unknown with no values, `—` when empty), and a `text` row with the full
  `ad_documents.text` without truncation: original line breaks are preserved,
  consecutive blank lines collapse to at most one empty line, sentence-ending
  periods start a new line without splitting common abbreviations or decimals,
  and only lines wider than 100 content characters are wrapped, falling back
  to the truncated brief snippet when there is no full text. JSON keeps the
  separate `requirements` object and truncated `snippet`.
- The occupation hint is display-only. It shows at 0.55 and above, and between
  0.55 and 0.65 only when at least two results carry the concept. It never
  filters or reorders.
- Links: text output shows one `link` row, using a valid
  `ad_documents.application_url` normalized to http(s) when present and
  falling back to the ad url when missing or invalid. JSON keeps both `url`
  and `application_url`.
- `--limit N` and `--offset N` page through the ranked list. Ranks are global,
  the candidate count is the full filtered set, and each page re-ranks the
  current database.
- `--urls` prints one apply-first URL per result with no headers and is
  incompatible with `--json` and `--explain`. The CLI never launches a
  browser; agents open the URLs themselves.
- `--skill NAME` resolves through `skill_terms` by normalized exact match, with
  a small alias map. Repeated values are OR; genuine ambiguity lists candidates
  and exits 2. Any status matches.
- `--entry-level` requires `entry_level=true` and confidence at least 0.7.
  `--max-experience N` includes `experience_required=false` and known minimums
  at or below N. `--include-unknown-requirements` adds ads with
  `requirements_stated=false` or no requirements row for entry level, and
  `experience_required IS NULL` for max experience. Missing requirements never
  pass a requirements filter otherwise.
- `src/embedding.ts` is shared; `adEmbeddingText`, `conceptEmbeddingText`,
  `textHash` and the stage thresholds stay in the occupations stage.

## List semantics

- `list` is a read-only command (`ams list [options]`), not a stage: no
  `stage_runs` row, no writes, read-only database, no model load.
- It reads only published views: `jobs_deduped` by default, `ads` with
  `--no-dedupe`, plus the skill views; it never joins embeddings.
- Defaults: live ads only, newest `date_posted` first with null dates last,
  tie-break `ad_id`, `--limit 10`, `--offset 0`. `--include-expired` keeps
  expired ads and `--sort newest|oldest` selects the posted-date direction.
- `--location NAME` resolves through the same gazetteer, aliases and
  ambiguity rules as `search`, filters on `workplace_addresses`, and excludes
  ads with no address. There is no `--include-unknown-location` for `list`.
- `--skill NAME` uses the same `skill_terms` resolution, alias map, OR
  semantics and ambiguity errors as `search`. Any status matches.
- Text output uses the same per-ad block as search with global ranks and no
  query, score, hint or timings. `--json` emits `{ query, candidates, results }`
  with `query = { sort, location, live, deduped, skills, limit, offset }`; the
  JSON `snippet` and `requirements` fields keep their search shape.
- `--urls` prints one apply-first URL per result, no headers, incompatible with
  `--json`.

## Update semantics

- `update` advances exactly one snapshot per run. It is a command, not a stage.
- The current snapshot is the latest successful `stage='ingest'` run_date. No
  new tracking table.
- If fulltext, requirements or occupations finished before the latest ingest,
  run them first for that snapshot, then continue. This repairs a partial
  earlier update.
- HEAD the next date before ingest. A 404 is "not available yet": exit 0 and
  write no failed `stage_runs` row.
- `--date` bootstraps an empty database only. With an existing snapshot it is
  rejected; the command always advances from the recorded snapshot.
- After a successful ingest, run fulltext, requirements and occupations with
  the snapshot date, then HEAD the following date and report whether another
  step is waiting.
- No scheduler and no multi-day catch-up; run the command again.

## Show semantics

- `show <ad-id>` is a read-only command (`ams show <ad-id>
  [--json]`), not a stage: no `stage_runs` row, no writes, read-only database.
- The id is `ads.id`, printed by `search` in text and JSON.
- It reads `ads`, `ad_occupations`, `ad_documents`, `ad_events`,
  `ad_requirements` and `ad_skills`.
- Apply and ad links use the same normalization and selection as search:
  `apply` first, `ad` only when different.
- Deleted ads are not retained. `ad_events` only supplies the deletion
  snapshot for the message.
- `--json` emits `{ found, ad, occupation, document, requirements, skills }`;
  dates are ISO strings. Requirements carry entry level and confidence,
  experience, education, license, languages, items, evidence and flags. Skills
  carry `skill_id`, label, status, confidence, source and parsed evidence.

## Status semantics

- `status` is a read-only command (`ams status [--json]`), not a
  stage: no `stage_runs` row, no writes, database opened read-only.
- The snapshot date is the latest `stage_runs` row with `stage = 'ingest'` and
  `status = 'success'`. Never infer it from `ads` or from fulltext/occupations
  `run_date`; those stages use the run date.
- It reports facts only, including requirements coverage, entry-level count,
  ads with at least one skill, and the last successful requirements run. It
  does not compute an expected publication date and must not claim the database
  is "behind".
- `last_attempt` is a failed ingest row newer than the latest successful
  ingest, if one exists.
- The update duration is derived from the latest successful ingest
  `started_at` to the latest successful enrichment `finished_at`, only when
  fulltext, requirements and occupations all finished after the ingest. No new
  tracking row.
- The text delta shows inserted and deleted, not updated: canonical-hash churn
  makes updated meaningless. JSON includes `updated`.
