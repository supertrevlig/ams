# Stage 3: occupation normalization and classification

Status: milestones 1-4 implemented, backfilled and evaluated on a 300-ad gold set; search remains.

Stage 3 gives every ad a canonical occupation from the JobTech Taxonomy, a
derived SSYK-4/ISCO-4/occupation field, a confidence, and review flags. It also
produces the ad embeddings that later search will use.

Requirements extraction and search are out of scope.

## Approved decisions

1. Granularity: `occupation-name` (~2,000 concepts) for the assignment, with
   SSYK-4 (~400) as the roll-up. Search and reporting both use the same row.
2. Trust the source concept: normalize and flag, do not reclassify everything.
   Reclassify only ads with no concept and ads whose concept clearly conflicts
   with the text.
3. Local ONNX embeddings through `@huggingface/transformers`:
   `Xenova/bge-m3`, CLS pooling, 1024 dims, fp16 on CUDA, batch 8, 3,000
   characters. Measured 51-62 ms/ad on the RTX 2060 (66 minutes for the
   corpus). e5-small was an interim CPU choice while CUDA was unavailable;
   `AMS_EMBED_DEVICE=cpu` keeps a BGE-M3 CPU escape hatch.
4. Requirements extraction is skipped for now.
5. No search CLI or UI in this stage.

## What the data showed

Measured on the 2026-12-14 snapshot.

- 39,925 ads (96.1%) carry a taxonomy occupation concept in
  `occupation.occupationalCategory.codeValue`.
- Those are 1,973 distinct IDs, all valid `occupation-name` concepts. 752 of
  them are deprecated and cover 11,259 ads (28.2%).
- 551 ads have an occupation name but no concept ID; 1,056 have no occupation.
- `ssyk_lvl4` is not a function of the concept: 1,136 of 1,973 concepts appear
  with more than one SSYK across ads, affecting 37,252 ads (93%). Derive SSYK
  from the concept through the taxonomy instead.
- The existing enrichment has occupation candidates for 40,119 ads and none for
  1,413. Exact label agreement with the archive concept is 25%, but most
  differences are synonyms or granularity (`Rörmokare`/`VVS-montör`,
  `Butiksmedarbetare`/`Butikssäljare, dagivaro`). The taxonomy reconciles them.
- The taxonomy has 2,027 active and 2,123 deprecated occupation names. Concepts
  have `alternative_labels`, `replaced_by`, `substituted_by`, SSYK-4, ISCO-4,
  occupation field, and thousands of linked `job-title` concepts, many in
  English. Example: `Systemutvecklare` links to `Software Engineer`,
  `Functional developer`, `Fullstack-utvecklare`, `Tech lead`.
- A deprecated concept has both `replaced_by` (one) and `substituted_by`
  (several). `replaced_by` is the canonical forward mapping.

## Progress

- Taxonomy loaded: 4,150 concepts, 20,621 terms, 30,003 relations.
- Migration 004 replaced the fixed `FLOAT[1024]` vectors with `FLOAT[]` so the
  model can change without another schema change.
- Concept embeddings: 2,027 active concepts, BGE-M3, 1024 dimensions.
- Final ad embedding backfill: 41,532 ads in 66 minutes, plus 2,027 concept
  vectors. Every ad has one 1024-dimensional unit vector. The e5-small
  backfill (118 minutes) was superseded once CUDA was available.
- SQL text hashing was abandoned: DuckDB counts a leading UTF-8 BOM and the
  Node client strips it, so identical text hashed differently. Migration 005
  adds `source_hash = ads.canonical_hash` and the incremental check uses that.
- Final assignment: 28,666 source, 11,259 remapped, 853 label, 593 embedding,
  161 unresolved. 41,371 ads (99.6%) are assigned, all with a taxonomy SSYK.
- The gold set showed ambiguous labels are wrong 87% of the time while the
  embedding top-1 is right 57%. Ambiguous labels are now routed through the
  embedding: 568 reclassified, 8 left unresolved. That took the ambiguous
  stratum from 13% to 56.5% and the overall gold accuracy from 55.0% to 58.5%.
- Review set 1,865 (4.5%): 1,129 `low_similarity`, 725 `label_unverified`,
  719 `embedding_ambiguous`, 161 unresolved, 79 `enrichment_conflict`.
- Enrichment conflicts are restricted to provisional assignments, compare
  occupation fields, and require a prediction of at least 0.5.
- Thresholds retained after calibration: low 0.45, high 0.65, validate 0.62,
  margin 0.04. Looser thresholds reach 61% on the sample but assign more
  low-confidence guesses.
- Gold set: 300 ads, five independent LLM annotation passes over candidate
  lists, 282 scorable, 14 `none`, 4 `unresolved`. It is model-annotated, not
  human-annotated; treat it as a strong error analysis, not ground truth.
- Gold accuracy by stratum: source random 78.8%, source low 34.8%, label random
  52.9%, label ambiguous 56.5%, embedding 88.0%, unresolved 0% under the
  conservative high threshold. Overall sample 58.5% against 56.0% for kNN and
  55.0% before the ambiguous fix. The +5 point target was not met on this
  stratified sample.
- Artifacts: `evaluation/occupations-gold.tsv` (ids and taxonomy labels only),
  `evaluation/occupations-sample.json` (sanitized metadata, no ad text),
  `evaluation/occupations-metrics.json`, and the sample/score scripts.
- All 41,532 ads assigned in the first run: 28,666 source, 11,259 remapped,
  1,447 label, 160 unresolved. 41,372 ads (99.6%) have an active concept and
  a taxonomy-derived SSYK; 0 deprecated concepts remain assigned.
- Every label assignment carries `label_unverified` until embeddings validate
  it (1,447 ads). 589 are additionally `label_ambiguous`.
- The source SSYK column is ignored: the Allakando concept now resolves to
  3333 for all 102 ads instead of the four codes the source carried.

## Layout

```
migrations/003_occupations.sql
src/stages/occupations/
  index.ts        run/execute, orchestration, reports
  taxonomy.ts     GraphQL client, pagination, taxonomy loading
  normalize.ts    label normalization, splitting, fuzzy match, scoring
  assign.ts       source resolution, deprecated mapping, flags
  embed.ts        ONNX model wrapper, batching, vector storage
  gold.ts         evaluation helpers and metrics
  occupations.test.ts
  fixtures/       synthetic taxonomy JSON and ad rows
```

One line in `src/cli.ts`. No imports from `fulltext/` or `ingest/`; stage 3
reads the published `ads` and `ad_documents` views.

## Schema (migration 003)

```sql
CREATE TABLE occupations_meta (
  key VARCHAR PRIMARY KEY,
  value VARCHAR NOT NULL
);

CREATE TABLE occupations_concepts (
  concept_id VARCHAR PRIMARY KEY,
  preferred_label VARCHAR NOT NULL,
  definition VARCHAR,
  deprecated BOOLEAN NOT NULL,
  replaced_by VARCHAR,
  ssyk_lvl4 VARCHAR,
  ssyk_label VARCHAR,
  isco_lvl4 VARCHAR,
  isco_label VARCHAR,
  occupation_field VARCHAR,
  occupation_field_id VARCHAR
);

CREATE TABLE occupations_terms (
  concept_id VARCHAR NOT NULL,
  term VARCHAR NOT NULL,
  kind VARCHAR NOT NULL,        -- preferred | alternative | job_title | keyword
  normalized VARCHAR NOT NULL
);

CREATE TABLE occupations_relations (
  from_id VARCHAR NOT NULL,
  relation VARCHAR NOT NULL,    -- substituted_by | related
  to_id VARCHAR NOT NULL
);

CREATE TABLE occupations_assignments (
  ad_id VARCHAR PRIMARY KEY,
  source_concept_id VARCHAR,
  concept_id VARCHAR,
  method VARCHAR NOT NULL,      -- source | source_remapped | label | embedding | unresolved
  confidence DOUBLE,
  flags VARCHAR[] NOT NULL,
  source_hash VARCHAR NOT NULL,
  assigned_at TIMESTAMP NOT NULL
);

CREATE TABLE occupations_embeddings (
  ad_id VARCHAR PRIMARY KEY,
  model VARCHAR NOT NULL,
  source_hash VARCHAR,
  text_hash VARCHAR NOT NULL,
  vector FLOAT[] NOT NULL,
  created_at TIMESTAMP NOT NULL
);

CREATE TABLE occupations_concept_embeddings (
  concept_id VARCHAR PRIMARY KEY,
  model VARCHAR NOT NULL,
  vector FLOAT[] NOT NULL,
  created_at TIMESTAMP NOT NULL
);
```

Published views:

```sql
CREATE VIEW occupation_concepts AS SELECT * FROM occupations_concepts;
CREATE VIEW occupation_terms AS SELECT * FROM occupations_terms;

CREATE VIEW ad_occupations AS
SELECT
  a.id AS ad_id,
  g.source_concept_id,
  g.concept_id,
  c.preferred_label AS occupation_name,
  c.ssyk_lvl4,
  c.ssyk_label,
  c.isco_lvl4,
  c.isco_label,
  c.occupation_field,
  g.method,
  g.confidence,
  g.flags,
  g.assigned_at
FROM ads a
LEFT JOIN occupations_assignments g ON g.ad_id = a.id
LEFT JOIN occupations_concepts c ON c.concept_id = g.concept_id;

CREATE VIEW ad_embeddings AS
SELECT ad_id, model, text_hash, vector, created_at FROM occupations_embeddings;
```

`ad_occupations` has one row per live ad; `concept_id IS NULL` means unresolved.
`occupation_concepts` includes deprecated concepts with their replacement links.

## Taxonomy ingest

Source: `https://taxonomy.api.jobtechdev.se/v1/taxonomy/graphql`, GET with a
`query` parameter, no key. Responses are cached as raw JSON in
`data/taxonomy/` and loaded into DuckDB.

Fetch all `occupation-name` concepts, active and deprecated, 500 per page
(4,150 concepts, 9 pages). Fields:

```graphql
id preferred_label alternative_labels deprecated definition
broader(type: ["ssyk-level-4", "isco-level-4"]) {
  id type preferred_label ssyk_code_2012 isco_code_08
  broader { id type preferred_label }
}
related(type: ["job-title", "keyword", "occupation-field"]) {
  id type preferred_label
}
replaced_by { id }
substituted_by { id }
```

The SSYK concept's `broader` gives the occupation field when `related` does not.
`occupation-field` ids and labels are stored on the concept row.

Refresh policy: fetch when `occupations_meta.taxonomy_fetched_at` is missing or
older than 30 days, or when `--refresh-taxonomy` is passed. Offline runs use the
cache. The taxonomy updates roughly every two months.

Loading uses NDJSON batches and `read_json` with explicit columns, then
delete + insert, consistent with the other stages.

## Assignment

Order per ad:

1. **Source concept.** Read `occupation.occupationalCategory.codeValue`.
   - Active concept: method `source`, confidence 1.0.
   - Deprecated with one `replaced_by`: remap, method `source_remapped`,
     confidence 0.9, flag `deprecated_remapped`.
   - Deprecated with no `replaced_by` but exactly one `substituted_by`: remap,
     method `source_remapped`, confidence 0.8, flag `deprecated_remapped`.
   - Deprecated with several substitutions and no replacement: keep the
     deprecated concept, flag `ambiguous_replacement` (do not guess).
   - Not found in the taxonomy: flag `unknown_source`, fall through.
2. **Source name without a concept.** Match the archive `occupation.name`
   against `occupation_terms`.
3. **No occupation.** Match the headline, then the first 1,000 characters of
   `ad_documents.text`, against `occupation_terms`.
4. **Embedding kNN.** Only for unresolved ads and ads carrying
   `ambiguous_replacement`, `low_similarity`, or `enrichment_conflict`.
5. **Unresolved.** `concept_id = NULL`, method `unresolved`, flag `unresolved`.

Every assigned concept derives SSYK-4, SSYK label, ISCO-4, ISCO label, and
occupation field from the taxonomy, never from `ads.ssyk_lvl4`.

### Label matching

- Normalize: lowercase, NFD, strip diacritics, non-alphanumerics to spaces,
  collapse whitespace.
- Split preferred labels on `/`, `,`, `;`, and ` och ` into variants.
- Score: preferred label 1.0, alternative label 0.98, job title 0.9, keyword
  0.7. Exact token containment scores 0.85. Dice similarity on bigrams catches
  typos; accept at 0.88 for terms of six characters or more.
- If the top two concepts are within 0.05, keep the higher one and add
  `label_ambiguous`.
- Job titles and keywords are numerous and broad; they only win when no
  preferred/alternative label matches. Single-word job titles are never used
  for containment, and comma qualifiers (`Driftchef, data`) are not indexed as
  standalone titles. Every label assignment is flagged `label_unverified`.

### Embedding kNN

- Concept text: preferred label + alternative labels + up to five job titles +
  definition truncated to 400 characters. Embedded once per taxonomy version
  (`occupations_concept_embeddings`).
- Ad text: headline + `ad_documents.text` truncated to 8,000 characters, or
  `brief_description` when no document exists.
- Top-1 by cosine. Assign only when the score is above the calibrated threshold
  and at least 0.05 above the second concept; otherwise keep the higher one and
  flag `embedding_ambiguous`.
- Embedding may override a source concept only when the source assignment's
  similarity is below the low threshold and the embedding winner is above the
  high threshold by a clear margin. Otherwise the source is kept and flagged.

### Flags

`deprecated_remapped`, `ambiguous_replacement`, `unknown_source`,
`no_source_concept`, `label_unverified`, `label_ambiguous`,
`embedding_ambiguous`, `low_similarity`, `enrichment_conflict`, `unresolved`.

- `low_similarity`: cosine between the ad embedding and the assigned concept
  embedding is below the low threshold (0.45).
- `enrichment_conflict`: only on provisional assignments, only when the
  enrichment prediction is at least 0.5, and only when the mapped concept is in
  a different occupation field (SSYK major group as fallback). This replaced a
  raw SSYK-4 comparison, which flagged 11,125 mostly synonymous ads.

All assignment rows are rewritten when `ads.canonical_hash` changes or the
taxonomy is refreshed.

## Embeddings

Model: `Xenova/bge-m3` through `@huggingface/transformers`.

```ts
const extractor = await pipeline('feature-extraction', 'Xenova/bge-m3', {
  dtype: 'fp16',
  device: 'cuda',
});
const output = await extractor(texts, { pooling: 'cls', normalize: true });
```

- 1024 dimensions, L2-normalized, fp16 on the CUDA provider. Cache the model in
  `data/models` with `env.cacheDir`; both the model and the cache are gitignored.
- Batch size 8, 3,000 characters. The 6 GB card fits one model; set
  `AMS_EMBED_DEVICE=cpu` to fall back to q8 CPU (1.66 s/ad).
- `text_hash = md5(text)` is stored for provenance. The incremental check uses
  `source_hash = ads.canonical_hash`, because SQL text hashing cannot reproduce
  the client's string (leading UTF-8 BOM). Re-embed when `canonical_hash` or the
  model changes.
- Store vectors in 500-row batches via NDJSON and `read_json` with an explicit
  `FLOAT[]` column, then delete + insert. No row-wise updates.
- Concept embeddings: all active concepts, same model, built after a taxonomy
  refresh.
- `--limit N` caps the ads processed in the embedding phase; source and label
  assignments always run for all ads because they are cheap.
- Checkpoint every batch so a crash resumes. Measured on this machine:
  51-62 ms/ad for BGE-M3 on CUDA, 1.66 s/ad on CPU. The final backfill took
  66 minutes for 41,532 ads and 2,027 concepts.

## Run loop

1. Refresh or load the taxonomy.
2. Upsert `occupations_concepts`, `occupations_terms`, `occupations_relations`.
3. Build concept embeddings if the taxonomy version changed or none exist.
4. Assign source/label for every candidate ad (missing assignment, changed
   `canonical_hash`, or refreshed taxonomy).
5. Embed ads missing a vector, changed text hash, or a different model.
6. Run kNN and validation for unresolved/flagged ads; update assignments.
7. Write a `stage_runs` row (`stage = 'occupations'`).
8. Report counts and duration.

Dry run: taxonomy status, candidate counts, embedding backlog, no network and
no model load.

## Evaluation

Gold set: 300 ads.

- 150 random ads with a source concept.
- 75 ads with an occupation name but no concept, or no occupation.
- 75 ads flagged by the first pass (`low_similarity`, `enrichment_conflict`,
  `ambiguous_replacement`).

Manual label: best active concept, or `unresolved`. Store as a TSV of ad ids and
taxonomy ids only, no ad text, in `evaluation/occupations.tsv`.

Metrics:

- Coverage: share of ads with an active concept.
- Top-1 concept accuracy and top-1 SSYK-4 accuracy.
- Flag precision: how often a flagged ad is actually wrong.
- Baselines: raw source concept, normalized source concept, enrichment top-1
  mapped to a concept, lexicon match, embedding kNN, final hybrid.

Calibrate the low/high similarity thresholds and the fuzzy threshold on the gold
set. Record the winning configuration in the plan's results section when done.

Targets (adjust after the baseline run):

- Coverage of an active concept is at least 99%.
- Gold top-1 concept accuracy at least five points above the best baseline.
- SSYK-4 top-1 accuracy at least 90%.
- Flag rate under 10% of ads.

## CLI and report

`node src/cli.ts occupations [--limit N] [--refresh-taxonomy] [--refresh-embeddings] [--dry-run] [--date]`.

Metrics:

- taxonomy concepts, terms, pages, fetched at
- ads, source, remapped, label, embedding, unresolved
- flagged
- embeddings created, reused
- duration

`package.json` gets an `occupations` script. No search command.

## Tests

`node --test`, colocated, synthetic fixtures, no network and no model.

- Taxonomy pagination, GraphQL parsing, deprecated and replacement fields.
- Normalization: diacritics, slashes, compounds, typos.
- Source resolution: active, replaced_by, single substituted_by, ambiguous,
  unknown id.
- SSYK/ISCO/field derivation.
- Label matching and ambiguity.
- Embedding batch/flush/checkpoint with a fake `embedTexts` returning
  deterministic 1024-dimensional vectors.
- kNN assignment with a tiny synthetic concept set.
- Dry run, limit, rerun, canonical hash change, taxonomy refresh.
- `FLOAT[]` round-trip through `read_json`.

Inject dependencies (`fetchTaxonomy`, `embedTexts`, db path, tmp dir) through an
`execute(options, deps)` function, like `fulltext`.

## Milestones

1. Migration 003, taxonomy client and loader, published views, tests.
2. Source normalization, deprecated resolution, SSYK derivation, flags,
   coverage report over all 41,532 ads.
3. ONNX embedding pipeline, concept embeddings, vector storage, tests.
4. Residual label/kNN classification, gold set, metrics, full backfill.

Acceptance for each milestone: `npx tsc --noEmit`, `node --test`, and the
reported counts match expectations.

## Risks

- BGE-M3 on CPU may be slower than estimated; `--limit` and checkpointing make
  it resumable.
- GraphQL pagination or response size may change; the raw cache keeps the last
  good snapshot.
- Deprecated replacement is ambiguous for some concepts; those are flagged, not
  guessed.
- Source labels are noisy; the gold set quantifies this.
- Swedish compounds and typos are only partly handled by labels; embeddings
  cover the rest.
- Loading 41k vectors through NDJSON is the disk-heavy step (~500 MB transient).
- The taxonomy licence and API must be treated as a cached reference snapshot.

## Out of scope

- Requirements extraction (`education`, `experience`, licences, language,
  `no_formal_requirements`).
- Search CLI or UI.
- LLM adjudication of flagged ads.
- Skills and competence classification.
- Cross-board deduplication.
