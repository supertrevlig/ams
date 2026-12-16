# Code and test quality critique

The repository has clear stage boundaries, published views, synthetic fixtures, and substantial unit and database-backed tests. The following are specific risks found in the current implementation. Each entry explains the concern and suggests a direction rather than changing the implementation.

1. **Cross-host redirects can bypass the destination's robots policy.** `src/stages/fulltext/crawl.ts:515-556` fetches with `redirect: 'follow'` and only checks the final host's robots rules *after* the request has reached that host. A disallowed destination can therefore already have been fetched. **Hint:** Handle redirects manually, checking robots rules and host delay before each hop; add a two-server redirect test proving the disallowed destination never receives a page request.

2. **Enrichment-only changes do not invalidate extracted skills.** `src/stages/requirements/index.ts:155-184` derives its skill revision from `text_hash` and document `content_hash`, but `extractSkills` also consumes `text_enrichments_results` at lines 573-576. A source update that changes only the enrichment can alter the desired skills without making the ad a candidate. **Hint:** Track a separate enrichment revision for skills (without changing the requirements revision), and test an enrichment-only update after an initial extraction.

3. **The occupation taxonomy client can silently accept a truncated catalog.** `src/stages/occupations/taxonomy.ts:287-311` stops after `MAX_PAGES` and returns whatever was collected, even when the last page is full. `storeTaxonomy` then replaces the entire catalog. A larger upstream taxonomy could quietly remove concepts and change assignments. **Hint:** Fail if the page limit is reached without a short final page; test the boundary with a deliberately small page limit or an injectable maximum.

4. **Concept embeddings are cleared before replacement is durable.** `src/stages/occupations/index.ts:615-648` commits `DELETE FROM occupations_concept_embeddings` separately, then fills the table in batches. A crash or failed batch leaves search hints and occupation validation with zero or partial concept vectors until a successful rerun. **Hint:** Build a complete replacement in a staging table and swap or replace it transactionally; inject a mid-refresh failure in a database-backed test and assert the previous vectors remain available.

5. **Some unresolvable ads remain perpetual full-text candidates.** `src/stages/fulltext/index.ts:83-105,209-219` selects ads without targets, but the `unsupported` branch merely increments a counter and never writes a target or document. Such ads are resolved again on every run, despite `unsupported` being an allowed document status in `migrations/002_fulltext.sql`. **Hint:** Persist a terminal resolution state keyed by the ad's `resolution_hash`, and test that a second run does not reconsider it until the input changes.

6. **Permanent API 404s are repeatedly fetched.** `src/stages/fulltext/api.ts:138-157` maps a 404 to `http_error`; `src/stages/fulltext/index.ts:95-100` refetches any stored status other than `ok` or `removed`. This contradicts the documented permanent-404 behavior and creates repeat traffic for dead ads. `src/stages/fulltext/api.test.ts:73-76` currently asserts the nonterminal classification. **Hint:** Represent a missing per-ad API result as `removed` (or another terminal state), then test two stage runs with a 404 and unchanged `resolution_hash`.

7. **The API and crawler disagree on what counts as empty text.** `src/stages/fulltext/api.ts:91-94` accepts any nonempty description as `ok`; `src/stages/fulltext/crawl.ts:574-582` requires at least 200 extracted characters. As a result, a one-character API description can be published as successful full text, affecting downstream embedding and extraction. **Hint:** Apply a shared minimum-text rule or document an intentional difference, and test the API response just below and above the threshold.

8. **A missing input field can pass through the explicitly typed JSONL load.** `src/stages/ingest/load.sql` supplies `read_json` columns, but `src/stages/ingest/index.ts:39-42` checks only the staged row count; there is no validation that required source fields actually appeared and retained the expected shape. Explicit columns alone do not establish a strict per-record schema: absent optional-looking fields can become NULL and the current-state rebuild can commit them. **Hint:** Validate required fields and nested objects in SQL before applying the delta, and add malformed/missing-field fixture tests that assert the transaction rolls back.

9. **The download and tar extraction boundaries lack direct failure tests.** `src/stages/ingest/fetch.ts` handles HEAD, streamed `.part` files, content-length mismatches, hashing, cleanup, and rename; `src/stages/ingest/extract.ts` handles an external `tar` process and partial-file cleanup. `src/stages/ingest/ingest.test.ts` starts at `applySnapshot` with an already extracted JSONL file. **Hint:** Test downloads against a local HTTP server and extraction against synthetic tarballs, including short bodies, HTTP failures, missing members, and cleanup of partial files.

10. **Search tests sidestep the real published-view schema.** `src/search/query.test.ts:29-95` creates simplified tables named `ads`, `ad_skills`, `ad_requirements`, and other published views rather than applying the numbered migrations. That usefully isolates ranking logic, but a migration/view change can break actual search without breaking these tests. **Hint:** Keep the lightweight query tests and add at least one integration test that migrates a fresh DuckDB database, seeds stage-owned tables, and queries through the real views.

11. **The shipped evaluation metrics are not guarded by the regular test command.** `package.json` runs `node --test`, while the requirements, skills, and occupations gold scoring tools live under `evaluation/` and are not included in the TypeScript project's `include` list (`tsconfig.json`). A rule or threshold change can pass unit tests while degrading the published precision/recall figures. **Hint:** Add a reproducible, explicitly invoked evaluation check (using synthetic fixtures for CI and the existing gold data only where the local database is available), with documented thresholds and a separate typecheck for evaluation scripts.

12. **Large orchestration functions make failure behavior hard to reason about.** `src/stages/occupations/index.ts` is nearly 1,200 lines and combines candidate SQL, taxonomy refresh, vector persistence, validation, pruning, and run reporting; the full-text and requirements stage indexes similarly mix selection, I/O, and persistence. The existing happy-path tests do not exercise every failure between batch commits. **Hint:** Split orchestration into stage-local components with explicit phase boundaries and test failure/restart behavior at each durable boundary, without moving helpers across stage folders.

## Status

1. **Addressed** — The crawler follows redirects manually, checking each destination's robots policy and host delay before requesting its page. Two-server tests cover blocked and allowed cross-host redirects. Typecheck and all 194 tests pass.
2. **Addressed** — Skills now track a separate enrichment hash in `requirements_skill_state` (migration 011), so enrichment-only updates re-extract skills without rewriting requirements. A database-backed test covers adding and removing an enrichment-only skill and the unchanged rerun.
3. **Addressed** — The occupation taxonomy client now rejects a full final page at its page limit rather than returning a partial catalog. Tests cover full and short final pages with a small page limit.
4. **Addressed** — Concept vectors are staged in batches and replace the published vectors and refresh metadata in one transaction. A database-backed test fails after the first staged batch, verifies the previous vectors and metadata remain available, and retries successfully.
5. **Pending**
6. **Pending**
7. **Pending**
8. **Pending**
9. **Pending**
10. **Pending**
11. **Pending**
12. **Pending**
