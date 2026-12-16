# Stage 4: search

Status: implemented 2026-12-16. Decisions approved; the hint gained an
agreement gate after calibration.

Search is a read-only command over the current database. The goal is semantic
retrieval over ad text with structured location filtering: "Developer jobs in
Stockholm" must work without keyword overlap. It is CLI-first; a UI is later
and will consume the same JSON contract.

## Approved decisions

1. CLI-first. JSON is the machine interface; no web UI in this stage.
2. Ads with no `workplace_addresses` are excluded by default when a location
   filter is active, and included with `--include-unknown-location`.
3. Occupation is a hint only in v1. No `--occupation`, `--ssyk` or `--field`
   filters yet.
4. Similarity scores appear in normal text output only with `--explain`.
   JSON always carries the score.
5. Swedish queries are the target. English is accepted through BGE-M3's
   cross-lingual behaviour, not a quality goal.

## Interface

Search is not a stage: it writes nothing, takes no snapshot date, and writes no
`stage_runs` row. `cli.ts` handles `search` before stage dispatch.

```
node src/cli.ts search "utvecklare i Stockholm"
node src/cli.ts search "developer jobs in Stockholm" --limit 20
node src/cli.ts search "sjuksköterska natt" --location Göteborg
node src/cli.ts search "data engineer" --json
node src/cli.ts search "utvecklare" --explain
node src/cli.ts search --help
```

### Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--limit N` | 10 | Maximum results, positive integer |
| `--json` | off | Machine-readable output |
| `--explain` | off | Parse details, scores, hint score, model, timings |
| `--location <name>` | parsed | Municipality first, then region |
| `--municipality <name>` | parsed | Explicit municipality |
| `--region <name>` | parsed | Explicit region (accepts trailing `län` omitted) |
| `--include-expired` | off | Keep ads past deadline/validity |
| `--include-unknown-location` | off | Keep ads with no address under a location filter |
| `--no-dedupe` | off | Query `ads` instead of `jobs_deduped` |
| `--min-score X` | off | Optional cosine cutoff, 0–1 |
| `-h, --help` | — | Search usage |

The query is exactly one positional. Missing or extra positionals exit 2.
Unknown flags and invalid numbers exit 2. Unknown locations exit 2 with the
offending name. Runtime failures exit 1.

## Input parsing

Input is raw query text plus flags.

1. Fold for matching: NFD, strip diacritics, lowercase, collapse whitespace.
   Tokenize on non-letter/non-digit.
2. Load the gazetteer from the database:
   - distinct non-empty `workplace_addresses.municipality`
   - distinct non-empty `workplace_addresses.region`
   - aliases: English/exonym forms (`Gothenburg` → `Göteborg`), abbreviations
     (`Sthlm`, `GBG`), and each region with ` län` removed. A stripped region
     alias is skipped when it collides with a municipality name, so `Uppsala`
     stays a municipality and `Skåne` becomes `Skåne län`.
3. Match gazetteer phrases against contiguous query tokens, longest phrase
   first. One location per query; the first longest match wins.
4. Remove matched tokens from the semantic text. This happens even when a flag
   supplies the location, so location words never bias the query vector.
5. If the remaining text is empty (a location-only query), skip embedding and
   ranking by similarity; order by `date_posted` descending.
6. Flags override parsed location. `--location` resolves municipality first,
   then region. `--municipality` and `--region` are exact, folded matches.

No radius or distance search: addresses have municipality, region and country
only. "Stockholm" means the municipality, not the commuting region.

## Query embedding

- `createEmbedder` from the shared module, same `Xenova/bge-m3`, CLS pooling,
  1024 dimensions, device selection as stage 3 (`AMS_EMBED_DEVICE=cpu`
  fallback). Only the semantic text is embedded; no prefix.
- Guard before querying: `ad_embeddings.model` and
  `occupation_concept_embeddings.model` must both equal `Xenova/bge-m3`.
  A mismatch fails with instructions to rerun
  `node src/cli.ts occupations --refresh-embeddings`. Searching a stale vector
  set silently returns nonsense, so this is a hard error.
- The embedder is created lazily, only when semantic text exists.

## Filters and ranking

Candidates come from `jobs_deduped` by default, `ads` with `--no-dedupe`,
joined to `ad_embeddings` and left-joined to `ad_occupations`.

Live predicate:

```sql
a.is_valid
AND (a.application_deadline IS NULL OR a.application_deadline >= current_timestamp)
AND (a.application_deadline IS NOT NULL
     OR a.valid_through IS NULL
     OR a.valid_through >= current_date)
```

The first date clause drops ads past their application deadline. The second
drops ads without a deadline whose `valid_through` has passed. 2,150 ads are
stale by deadline and 2,136 by `valid_through` today.

Location predicate, for municipality:

```sql
EXISTS (SELECT 1 FROM unnest(a.workplace_addresses) x
        WHERE x.municipality = $location)
```

The region variant compares `x.region`. With `--include-unknown-location` the
predicate becomes `match OR array_length(a.workplace_addresses) = 0`.

Ranking:

```sql
list_cosine_similarity(e.vector, $query_vector) AS score
ORDER BY score DESC, a.date_posted DESC NULLS LAST, a.id
LIMIT $limit
```

Vectors are unit length, so this is a dot product. No recency boost in v1;
"live" removes the worst staleness. `--min-score` adds a cutoff for tuning;
default is no cutoff because BGE-M3 scores are not comparable across queries.

Candidate count comes from `count(*) OVER ()` before the limit. Zero rows means
zero candidates.

Measured on the current database: full cosine scan over 41,532 vectors takes
about 0.7 s including DuckDB startup; the full join plus location filter and
top-10 took 1.3 s with a synthetic query vector. No index, no HNSW.

Vector binding: `listValue(queryVector)` from `@duckdb/node-api` as a
`FLOAT[]` parameter. Verified the API exposes `listValue`/`bindList`.

## Occupation hint

A semantic hint makes the black box legible: embed the semantic text, compare
against active concept vectors, take the top-1.

- New published view `occupation_concept_embeddings` exposes
  `concept_id`, `model`, `vector`, `created_at` from
  `occupations_concept_embeddings`. Migration `006_search.sql`; append-only.
- Query joins the view to `occupation_concepts` where `deprecated = false`,
  orders by cosine, limits 1.
- Normal text shows the hint at a score of at least `HINT_MIN_SCORE` (0.55).
  Between 0.55 and `HINT_STRONG_SCORE` (0.65) it must also agree with at least
  `HINT_MIN_MATCHES` (2) results, measured by matching `concept_id`. Generic
  queries otherwise point at arbitrary narrow concepts: "kock restaurang"
  matched "Kocksteward, fartyg" at 0.62 with zero agreeing results, while
  "utvecklare" matched "Systemutvecklare" at 0.58 with nine. `--explain` always
  shows the top-1 with its score.
- The hint never filters or reorders results.

The view is required. If it is missing, search fails with an actionable
message: run `node src/cli.ts occupations --dry-run` once to apply migration
006 (any write-open stage applies migrations before doing work). No implicit
migration from a read-only command.

## Output

### Text

Default, score hidden:

```
query    utvecklare i Stockholm
parsed   text="utvecklare" · location=Stockholm (kommun) · live · deduped
hint     Systemutvecklare (SSYK 2512)
3,394 candidates · 10 shown

 1  Backend-utvecklare till växande team
    Techbolaget AB · Stockholm · Vanlig anställning
    Publicerad 2026-12-10 · Sista ansökan 2027-01-09
    https://arbetsformedlingen.se/platsbanken/annonser/...
    Bygg API:er i TypeScript ...

 2  ...
```

`--explain` adds the score to each rank line (`1  0.712  ...`), the hint score,
the model/device, and timings:

```
hint     Systemutvecklare (SSYK 2512) · 0.61
model    Xenova/bge-m3 · 1024d · cuda
timing   model 2.1 s · embed 84 ms · query 310 ms
```

Formatting rules:

- Result fields: rank, headline, employer, location, employment type, posted
  date, deadline, URL, snippet. Missing values are omitted, not printed as
  `null`.
- Location line: municipality, else region, else `Plats saknas`. Multiple
  addresses show the first plus `+N`.
- Snippet: collapsed `brief_description`, truncated at a word boundary to
  about 180 characters. `brief_description` is non-null for every ad today;
  fall back to `left(ad_documents.text, 180)` only if that changes.
- No ANSI colour. Output stays pipe-friendly.
- Numbers use the existing `en-US` grouping convention.

### JSON

Stable shape, one object per search:

```json
{
  "query": {
    "raw": "utvecklare i Stockholm",
    "semantic": "utvecklare",
    "location": {
      "kind": "municipality",
      "name": "Stockholm",
      "region": "Stockholms län"
    },
    "live": true,
    "deduped": true,
    "includeUnknownLocation": false,
    "minScore": null
  },
  "candidates": 3394,
  "hint": {
    "concept_id": "...",
    "name": "Systemutvecklare",
    "ssyk_lvl4": "2512",
    "score": 0.61
  },
  "timings": { "model_ms": 2100, "embed_ms": 84, "query_ms": 310 },
  "results": [
    {
      "rank": 1,
      "score": 0.712,
      "ad_id": "...",
      "headline": "...",
      "employer_name": "...",
      "municipality": "Stockholm",
      "region": "Stockholms län",
      "occupation": {
        "concept_id": "...",
        "name": "Systemutvecklare",
        "ssyk_lvl4": "2512"
      },
      "employment_type": "Vanlig anställning",
      "date_posted": "2026-12-10",
      "deadline": "2027-01-09",
      "url": "...",
      "snippet": "..."
    }
  ]
}
```

`score` is `null` for location-only queries. `hint` is `null` when there is no
semantic text. `timings` are wall-clock milliseconds.

## Architecture

New files:

```
src/embedding.ts          shared: createEmbedder, model constants
src/search/index.ts       runSearch(argv): parse -> embed -> query -> render
src/search/parse.ts       flags, gazetteer, location extraction
src/search/query.ts       searchAds(db, params): filters, ranking, count
src/search/render.ts      text and JSON formatters
src/search/parse.test.ts
src/search/query.test.ts
src/search/render.test.ts
migrations/006_search.sql
```

Changes:

- `src/stages/occupations/embed.ts` loses `createEmbedder`, `EMBEDDING_MODEL`,
  `EMBEDDING_DIMENSIONS`, device/dtype types and the model cache logic, which
  move to `src/embedding.ts`. Stage-specific `adEmbeddingText`,
  `conceptEmbeddingText`, `textHash` and `AD_TEXT_CHARS` stay in the stage.
  The occupations stage imports from `../../embedding.ts`.
- `src/cli.ts` detects `search` before stage parsing and delegates to
  `runSearch(process.argv.slice(3))`. Global stage usage gains a `Commands`
  line. Search has its own `parseArgs`, so stage flags do not leak.
- `src/search/index.ts` opens the database read-only:
  `openDb({ path: 'data/jobad.duckdb', readOnly: true })`. Search never writes,
  never migrates, never touches `stage_runs`.
- `AGENTS.md`: shared-code rule now allows `src/embedding.ts`; add search
  semantics (read-only, published views only, location policy, hint policy,
  score policy, live predicate).
- `README.md`: search usage and flags, parsing rules, filters, output and JSON
  contract, limits; add `occupation_concept_embeddings` to the published views.

Search reads only published views: `ads`, `jobs_deduped`, `ad_documents`,
`ad_occupations`, `occupation_concepts`, `ad_embeddings`, and the new
`occupation_concept_embeddings`. It never reads `ingest_*`, `fulltext_*` or
`occupations_*`.

## Edge cases

- Query equals a location: semantic text empty, no embedding, no hint, newest
  live ads in that location.
- Query with no location and no semantic text (empty input): usage error.
- Unknown location flag: exit 2, no query.
- Ambiguous name (`Uppsala` municipality vs `Uppsala län`): municipality wins
  for the bare name; `Uppsala län` selects the region.
- Multiple locations in free text: first longest match; documented.
- Ad with multiple addresses: match if any address matches.
- Ad with empty-string municipality/region entries: ignored by the EXISTS
  predicate.
- Missing database: clear error, exit 1.
- Model cache missing: `@huggingface/transformers` downloads it; this is the
  only network access search can trigger.
- A write stage running concurrently: read-only open fails with DuckDB's lock
  error; runs are manual and sequential.
- Stale concept or ad vectors: hard error, not a warning.

## Tests

All fixtures synthetic; no real ad text.

- `parse.test.ts`: municipality, region, alias (`Gothenburg`, `Sthlm`), region
  with `län` omitted, flag override, location-stripping also with flags,
  location-only query, unknown flag value, collision handling (`Uppsala`).
- `query.test.ts`: in-memory database via `openDb({ path: ':memory:',
  readOnly: true })` with hand-built `ads`/`jobs_deduped`/`ad_embeddings`/
  `ad_occupations` tables and 4-dimensional vectors. Covers ranking order,
  tie-break, live predicate, location predicate, unknown-location flag,
  dedupe selection, `--min-score`, and `count(*) OVER ()`.
- `render.test.ts`: default text hides scores; `--explain` shows them; JSON
  parses and has the documented keys; missing fields are omitted.
- Existing 55 tests must keep passing.

## Milestones

1. Move the embedder to `src/embedding.ts`; update stage 3 imports; run tests.
2. Add `migrations/006_search.sql`; apply it with
   `node src/cli.ts occupations --dry-run`; expose the view.
3. Implement `parse.ts` with the gazetteer and tests.
4. Implement `query.ts` (live, location, dedupe, ranking, count) and tests.
5. Implement `index.ts`, `render.ts`, and CLI wiring; manual query evaluation.
6. Tune `HINT_MIN_SCORE` on roughly ten queries; record the value.
7. Update README and AGENTS; final `npx tsc --noEmit` and `node --test`;
   commit.

## Acceptance criteria

- `node src/cli.ts search "utvecklare i Stockholm"` returns 10 relevant
  developer ads, all in Stockholm municipality, deduped and live.
- `node src/cli.ts search "developer jobs in Stockholm"` returns comparable
  results without keyword overlap.
- `node src/cli.ts search "sjuksköterska natt"` returns nursing ads.
- `node src/cli.ts search "Stockholm"` browses newest live Stockholm ads.
- A location filter excludes address-less ads unless the flag is set; the
  candidate count reflects the exact filter.
- `--json` output parses and matches the documented shape.
- Warm query is under 3 s excluding model load; model load is a few seconds.
- `npx tsc --noEmit` clean; `node --test` passes; no new test fixtures contain
  real ad text.
- Search leaves the database and `stage_runs` untouched.

## Known limits

- Scores are relative; there is no calibrated "good match" threshold. The
  result list is always top N.
- 46% of ads (19,136) have no address. Under a location filter they are
  invisible unless `--include-unknown-location` is set. Text-based location
  fallback is later data work.
- No radius search, no coordinates, one location per query.
- Remote is not a filter: only 180 ads mention distans/remote. Requirements
  extraction is the real fix.
- English queries work cross-lingually but score lower; 93% of the corpus is
  Swedish.
- The occupation hint is a display aid, not a classifier.

## Implementation notes (2026-12-16)

- Migration 006 applied; `occupation_concept_embeddings` has 2,027 vectors.
- `src/embedding.ts` gained `Embedder.load()` so search can separate model load
  from query embedding time. The occupations stage ignores it.
- Measured on the current database: model load 6–10 s per CLI invocation,
  query embedding about 350 ms, candidate query plus hint about 2.5 s.
- Hint calibration: "utvecklare" 0.584 with 9 agreeing results, "developer"
  0.581 with 9, "kock restaurang" 0.622 with 0, "sjuksköterska natt" 0.577 with
  0. The agreement gate suppresses the last two.
- Tests: 85 pass, including parse, ranking, filters, hint and rendering
  fixtures; all ad text is synthetic.

