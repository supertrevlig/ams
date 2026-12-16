# Stage 5: requirements and skills extraction

Status: planned, not implemented.

Extract structured qualification requirements and skill mentions from ad text
so search can answer:

- entry-level or no-experience ads
- Java vs Python developer ads
- ads that require a license or a degree

without relying on phrase similarity.

The stage command remains `requirements`; it now produces both
`ad_requirements` and `ad_skills`.

## Goal

For every live ad, distinguish:

- an explicit requirement (`minst 3 års erfarenhet`, `körkort B`)
- an explicitly preferred qualification (`meriterande med truckkort`)
- an explicit absence of a requirement (`ingen erfarenhet krävs`)
- requirements not stated
- a skill that is required, preferred, or merely mentioned
- a skill that is not in the catalog or not found

"Not stated" is not "none". A filter must never silently treat an unstated
requirement as satisfied.

## Scope

### Requirements fields

- `requirements_stated` — any requirement, preferred item or explicit
  no-requirement phrase was found.
- `entry_level` — explicit no-experience policy, not a guess from occupation.
- `entry_level_confidence`.
- `experience_required` — true / false / null.
- `experience_min_years`, `experience_max_years`.
- `education_level` — `none | primary | secondary | postsecondary | degree |
  null`.
- `education_required` — true / false / null.
- `license_required` — true / false / null.
- `license_codes` — e.g. `['B', 'CE']`.
- `languages` — `[{ language, level, required }]`.
- `certifications` — e.g. `['truckkort']`.
- `required_items`, `preferred_items`, `evidence`, `flags`, `confidence`.

### Skills fields

- `skill_id` from the JobTech Taxonomy `skill` concepts.
- `skill_label`, `status` (`required | preferred | mentioned`), `confidence`.
- `source` (`lexicon | enrichment`).
- `evidence` sentence and section.

### Out of scope

- Open-ended extraction of nouns that are not in the skill catalog.
- Proficiency levels beyond required/preferred/mentioned.
- Skills as a ranking boost; v1 is a hard filter.
- Runtime LLM calls. Extraction is local and deterministic.
- Embedding second opinion in v1.

## Data model

Migration `009_requirements.sql`.

Stage-owned tables, all prefixed `requirements_`:

```sql
CREATE TABLE requirements_extractions (
  ad_id VARCHAR PRIMARY KEY,
  source_hash VARCHAR NOT NULL,
  extractor_version VARCHAR NOT NULL,
  requirements_stated BOOLEAN NOT NULL,
  entry_level BOOLEAN NOT NULL,
  entry_level_confidence DOUBLE NOT NULL,
  experience_required BOOLEAN,
  experience_min_years INTEGER,
  experience_max_years INTEGER,
  education_level VARCHAR,
  education_required BOOLEAN,
  license_required BOOLEAN,
  license_codes VARCHAR[],
  languages JSON,
  certifications VARCHAR[],
  required_items JSON,
  preferred_items JSON,
  evidence JSON,
  method VARCHAR NOT NULL,
  confidence DOUBLE,
  flags VARCHAR[] NOT NULL,
  extracted_at TIMESTAMP NOT NULL
);

CREATE TABLE requirements_skill_concepts (
  concept_id VARCHAR PRIMARY KEY,
  preferred_label VARCHAR NOT NULL,
  definition VARCHAR,
  deprecated BOOLEAN NOT NULL,
  replaced_by VARCHAR
);

CREATE TABLE requirements_skill_terms (
  concept_id VARCHAR NOT NULL,
  term VARCHAR NOT NULL,
  kind VARCHAR NOT NULL,
  normalized VARCHAR NOT NULL
);

CREATE TABLE requirements_skills (
  ad_id VARCHAR NOT NULL,
  skill_id VARCHAR NOT NULL,
  status VARCHAR NOT NULL,
  confidence DOUBLE NOT NULL,
  source VARCHAR NOT NULL,
  evidence JSON,
  source_hash VARCHAR NOT NULL,
  extractor_version VARCHAR NOT NULL,
  extracted_at TIMESTAMP NOT NULL,
  PRIMARY KEY (ad_id, skill_id)
);

CREATE TABLE requirements_meta (
  key VARCHAR PRIMARY KEY,
  value VARCHAR NOT NULL
);

-- An ad may have zero skill rows, so a state row distinguishes "extracted,
-- no matches" from "not extracted yet" and tracks the catalog hash.
CREATE TABLE requirements_skill_state (
  ad_id VARCHAR PRIMARY KEY,
  source_hash VARCHAR NOT NULL,
  extractor_version VARCHAR NOT NULL,
  catalog_hash VARCHAR NOT NULL,
  extracted_at TIMESTAMP NOT NULL
);
```

Migration `010_requirements_skill_state.sql` adds the state table after
`009_requirements.sql`.

Published views:

- `ad_requirements` — the requirements row per ad.
- `skill_concepts`, `skill_terms` — the active catalog, for `--skill`
  resolution.
- `ad_skills` — `ad_id`, `skill_id`, `skill_label`, `status`, `confidence`,
  `source`, `evidence`, `extracted_at`.

Downstream reads only these views.

## Skill catalog

The JobTech Taxonomy `skill` type currently has 7,084 concepts (6,784 active,
300 deprecated) and about 8,000 terms, including Java, Python, C#, C++,
JavaScript, TypeScript, Kotlin, Rust, frameworks, tools, certifications and
domain skills.

- Fetch `concepts(type: "skill", include_deprecated: true)` with
  `preferred_label`, `alternative_labels`, `definition`; resolution prefers
  active concepts.
- Cache in `requirements_skill_concepts` and `requirements_skill_terms`.
- Refresh after 30 days or with `--refresh-skills`.
- Store `skills_fetched_at` and `skills_catalog_hash` in `requirements_meta`.
- A changed catalog hash forces skill re-extraction.
- Deprecated concepts remain resolvable but are not preferred for `--skill`.

This is the practical meaning of "every skill": every term in a controlled
catalog, with aliases added as evaluation finds gaps.

## Requirements extraction

### Inputs and revision

- `ads.headline`, `ads.brief_description`, `ad_documents.text`.
- Cap text at 100,000 characters; flag `truncated_text`.
- Revision:
  ```sql
  md5(coalesce(a.text_hash, '') || chr(31) || coalesce(d.content_hash, ''))
  ```

### Segmentation and context

- Split lines and sentences; detect required sections (`krav`,
  `kvalifikationer`, `din profil`, `vi söker`, `du har`, `requirements`) and
  preferred sections (`meriterande`, `önskvärt`, `det är ett plus`).
- Sentence cues override headings:
  - required: `krav`, `måste`, `ska ha`, `förutsätter`, `behöver`
  - preferred: `meriterande`, `önskvärt`, `helst`, `plus om`
- Unknown context gets `context_unclear` and lower confidence.

### Patterns

Experience:

- `minst 3 års erfarenhet`, `3–5 år`, `3 till 5 år`, `3+ år`
- `erfarenhet av` → required, years unknown
- `ingen erfarenhet`, `utan erfarenhet`, `erfarenhet är inget krav`,
  `behöver inte ha erfarenhet`, `krävs inte`
- `nyexaminerad`, `junior`, `trainee` are signals, not proof of entry level

Education:

- `ingen utbildning krävs`, `utbildning är inget krav` → `none`
- `gymnasie`, `gymnasial` → `secondary`
- `yrkeshögskola`, `eftergymnasial` → `postsecondary`
- `högskola`, `universitet`, `kandidatexamen`, `masterexamen` → `degree`
- `gymnasieexamen` is secondary and keeps a `credential` item; it is not
  `degree`

License and certification:

- `körkort` plus codes (`B`, `C`, `CE`, `D`)
- `truckkort`, `svetslicens`, `legitimation`, `certifiering`

Language:

- `svenska`, `engelska`, `flytande`, `talad`, `skriftlig`
- Stored, not filtered in v1.

### Required, preferred, none

- Required section or cue → required item.
- Preferred section or cue → preferred item.
- Negation of the keyword → explicit absence:
  - `ingen erfarenhet krävs` sets `experience_required=false`.
  - `erfarenhet är meriterande` sets `experience_required=false` and adds a
    preferred item.
- No requirement, preferred item or no-requirement phrase:
  `requirements_stated=false`, fields null or false, `entry_level=false`.

### Entry-level policy

`entry_level=true` only when all hold:

- An explicit no-experience phrase (`ingen erfarenhet krävs`, `inga
  förkunskaper`, `tidigare erfarenhet är inget krav`) or an explicit
  no-education phrase (`behöver inte vara utbildad`, `ingen
  massörsutbildning krävs`).
- `education_required` is not true.
- `license_required` is not true.
- No blocking required item remains: experience, education, credential,
  license or certification. A required language does not cancel entry level.

`entry_level_confidence` is the minimum confidence of the supporting patterns.
A license or degree cancels entry level. `junior` or `vi utbildar dig` alone
does not set it; they add flags (`junior_signal`, `training_offered`).

## Skill extraction

### Primary: catalog lexicon

- Build a normalized term index from `requirements_skill_terms` (8,080 terms).
- Scan the full ad text once with a trie / longest-match matcher.
- Boundary rules:
  - `Java` must not match inside `JavaScript`.
  - `C`, `C++`, `C#` are distinct; preserve `+` and `#`.
  - `.NET`, `Node.js`, `React.js` keep punctuation.
- Alias-aware: `Javautveckling`, `Pythonprogrammering`, `Csharp`, `JS`.
- Ambiguous terms need context or lower confidence:
  - `Go` (verb vs language), `R` (letter vs language), `Spring` (season vs
    framework), `React` (verb vs library), `C` (letter vs language).
- One row per `ad_id` + `skill_id`; if the same skill appears multiple times,
  keep the strongest status and best evidence.

### Secondary: existing enrichment

`ads.text_enrichments_results` has competencies for 42,590 ads. It is useful
but noisy (`not`, `client`, `ifn` appear as terms).

- Map enrichment terms to catalog concepts with the same index.
- Add matches not found by the lexicon with `source='enrichment'` and
  confidence derived from the prediction.
- Lexicon evidence wins on conflict; enrichment never lowers a status.

### Catalog policy

The user classified the broad catalog entries on 2026-12-16:

- Block as non-skills: employment terms/benefits (`Kollektivavtal`,
  `Avtalsförsäkringar`, `Lönestatistik`), generic words (`Verktyg`,
  `Dokumentation`, `Utvecklingsarbete`, `Webb`, `Research`), broad domains and
  care settings (`Logistik`, `Marknadsföring`, `Omvårdnad`, `Primärvård`,
  `Äldreomsorg`, `Vårdcentral`, `Vårdavdelning`, `Hemsjukvård`, `Habilitering`)
  and the ambiguous acronyms (`RAD`, `LAR/MSA`, `LAN`, `CAN`, `MOST`, `D`,
  `Mark/infrastruktur...`, `Smart...`, `ITS`, `FaR`).
- Credentials (`*examen`, `*utbildning`, `Lärarlegitimation`) are hard
  requirements. They are excluded from `ad_skills` and preserved as
  `credential` items in `ad_requirements.required_items`, alongside the
  education level.
- Broad work descriptions (`Programmering`, `Redovisning`, `Coaching`,
  `Kvalitetskontroll`, `GDPR`, `Produktutveckling`, `Ritningsläsning`,
  `Övervakning`, `Teknisk dokumentation`, `Läkemedel`, `Personalansvar`,
  `Lean`) stay in `ad_skills` with status `mentioned` only; they are never
  required or preferred.
- Requirements and skills have separate policy versions:
  `requirements-5` and `skills-4`, so a skill policy change re-extracts only
  skills. Version 3 fixed the stage writing JSON columns as JSON strings
  instead of parsed arrays/objects; requirements versions 4 and 5 and skills version 4 apply the gold-set tuning.
- The NDJSON batch rows carry `languages`, `required_items`, `preferred_items`,
  `evidence` and skill `evidence` as parsed values, never pre-stringified, so
  `read_json` stores real JSON arrays and objects.

### Status from sections

- Skill matched under `Krav` → `required`.
- Under `Meriterande` → `preferred`.
- Elsewhere → `mentioned`.
- If the same skill appears as required and preferred, keep `required`.
- Evidence stores the sentence, section, term and source.

## Stage behavior

Folder `src/stages/requirements/`:

```
index.ts            orchestration, incremental candidates, writes, prune
requirements.ts     pure extractRequirements(text)
skills.ts           catalog load, term matching, enrichment merge
sections.ts         shared line/sentence/section segmentation
patterns.ts         section cues and requirement regexes
taxonomy.ts         skill catalog GraphQL client/cache
requirements.test.ts
skills.test.ts
index.test.ts
```

- Command: `node src/cli.ts requirements`.
- Flags: `--limit N`, `--refresh`, `--refresh-skills`, `--dry-run`.
- Candidates: requirements are stale when the extraction row is missing, the
  text revision changed or `extractor_version` changed. Skills are stale when
  the state row is missing, the text revision changed, `extractor_version`
  changed or the catalog hash changed. A candidate can need only one side.
- Requirements and skills are written independently; a skills-only catalog
  refresh does not rewrite requirements.
- Batch 500 ads; delete + insert per batch; never row-wise updates.
- Prune requirements and skills for ads no longer in `ads`.
- Write a `stage_runs` row per run; failed runs roll back data and record a
  separate failed row.
- `extractor_version` constant, initially `requirements-1`.
- Add the stage to `update` after `fulltext`, before `occupations`.
  `UpdateDeps` and update tests gain the stage.
- `status` gains a requirements/skills line: extracted coverage, entry-level
  count, ads with at least one skill.

## Evaluation

### Requirements gold set

300 ads:

- 100 with explicit no-experience/no-education phrases.
- 100 with explicit experience/education/license mentions.
- 100 with no requirement section, across occupation fields.

Annotate experience required and years, education level, license, language,
entry level and evidence. LLM-annotated in two or three passes; error analysis,
not ground truth.

Targets before shipping requirements filters:

- entry-level precision >= 0.80, recall >= 0.50
- experience-required precision >= 0.85
- no false entry-level for a required license or degree

### Skills gold set

250 ads:

- 50 Java, 50 Python, 50 C#/C++/C
- 50 JavaScript/TypeScript/frontend
- 50 ambiguous or other (`Go`, `R`, `Spring`, `React`, cloud)

Annotate skill mentions and required/preferred status plus evidence.

Metrics:

- precision and recall by skill family
- alias coverage (`JS`, `Csharp`, `Javautveckling`, `Pythonprogrammering`)
- false positives: Java/JavaScript, C/C++/C#, Go, R, React, Spring
- enrichment contribution and noise

Targets:

- named-skill mention precision >= 0.90, recall >= 0.70
- ambiguous-skill precision >= 0.80
- `--skill Java` returns Java ads; `--skill Python` returns Python ads

Requirements filters and skill filters ship independently; a weak requirements
score does not block the skill filter.

### Requirements gold results

The 300-ad sample (100 explicit no-requirement, 100 explicit requirement,
100 no-requirement-section ads) was annotated independently in six batches.
The tuned extractor scores:

| metric | value | gate |
| --- | --- | --- |
| entry-level precision | 0.967 | >= 0.80 |
| entry-level recall | 0.937 | >= 0.50 |
| experience-required precision | 0.935 | >= 0.85 |
| experience-required recall | 0.800 | - |
| entry-level with required license/degree | 0 | 0 |
| education level exact | 0.557 | - |
| experience min-years exact | 0.896 | - |
| license-code exact | 0.759 | - |

Tuning added common no-experience and no-education phrasings, preferred
headings (`Det är meriterande om du:`), semicolon sentence splitting,
employer/benefit/compensation context filters, compound experience words
(`arbetslivserfarenhet`), English degree wording, and language-exempt entry
level. The sample file stores ids and strata only; ad text is read from the
database, so no real ad text is committed.

### Skills gold results

The 250-ad sample has 50 Java, 50 Python, 50 C/C++/C#, 50 frontend, 25
ambiguous (Go/Scala/Kotlin) and 25 Docker ads. R, Spring and cloud were not
covered because the active catalog has no usable concepts for them.

| metric | value | gate |
| --- | --- | --- |
| named-skill precision | 0.967 | >= 0.90 |
| named-skill recall | 0.956 | >= 0.70 |
| ambiguous-skill precision | 1.000 | >= 0.80 |
| ambiguous-skill recall | 1.000 | - |
| Java precision / recall | 1.000 / 0.980 | - |
| Python precision / recall | 0.939 / 0.979 | - |
| C-family precision / recall | 1.000 / 1.000 | - |
| frontend precision / recall | 0.906 / 0.829 | - |
| status exact (all present) | 0.713 | - |

Tuning strips `javascript:void(0)` and URL artifacts, splits slash and hyphen
variants (`c/c++`, `c#-utveckling`), adds a small alias map (`golang`, `js`,
`ts`, `go`, `javautveckling`, `pythonprogrammering`), tightens React/Node/Go
context, and broadens qualification/negation status cues. Status remains the
weakest part and is reported, not gated.

### Artifacts

```
evaluation/requirements-gold.tsv
evaluation/requirements-sample.json
evaluation/requirements-metrics.json
evaluation/sample-requirements.ts
evaluation/score-requirements.ts
evaluation/skills-gold.tsv
evaluation/skills-sample.json
evaluation/skills-metrics.json
evaluation/sample-skills.ts
evaluation/score-skills.ts
```

## Search and show

### Requirements flags

```
node src/cli.ts search "lager" --location Stockholm --entry-level
node src/cli.ts search "jobb" --max-experience 0
node src/cli.ts search "jobb" --entry-level --include-unknown-requirements
```

- `--entry-level`: `entry_level=true` and
  `entry_level_confidence >= 0.7`.
- `--max-experience N`:
  - include `experience_required=false`
  - include `experience_required=true` with `experience_min_years <= N`
  - exclude `experience_required IS NULL` unless
    `--include-unknown-requirements`
- `--include-unknown-requirements`:
  - for `--entry-level`, include `requirements_stated=false`
  - for `--max-experience`, include `experience_required IS NULL`

### Skill flag

```
node src/cli.ts search "utvecklare" --location Stockholm --skill Java
node src/cli.ts search "utvecklare" --skill Python
node src/cli.ts search "utvecklare" --skill Java --skill Kotlin
```

- Resolve the name through `skill_terms` (normalized exact match).
- Repeated `--skill` means OR (any listed skill).
- Match any `ad_skills` row regardless of status; a `--required-skill` mode is
  a follow-up.
- If the name matches multiple concepts, prefer the active preferred label;
  if still ambiguous, list candidates and exit 2.
- Filter with an `EXISTS` subquery on `ad_skills`; the view is keyed, so the
  cost is one lookup per candidate.
- Skills filters combine with location, entry-level, live, dedupe, paging and
  min-score.

Ads without an `ad_skills` row do not match `--skill`. Catalog gaps are a
known limitation, not an unknown flag in v1.

### Show

`show` prints two sections:

```
requirements
  entry level      yes (0.85)
  experience       none stated
  education        none stated
  license          B
  evidence
    - "Körkort B krävs" (Krav)

skills
  required         Java, Spring Boot
  preferred        Kubernetes
  mentioned        Kafka
```

`show --json` includes `requirements` and `skills` objects with evidence.

## Tests

- Requirements: years/range/minst/plus, negation, `meriterande`, sections,
  education mapping, license codes, English phrases.
- Entry level: explicit no-experience; license cancels; degree cancels;
  `junior` alone does not set it.
- Skills: Java vs JavaScript, C vs C++/C#, Python, aliases, `.NET`/`Node.js`,
  ambiguous Go/R/Spring/React context, required/preferred status, enrichment
  merge, longest match.
- Catalog: pagination, cache age, `--refresh-skills`, catalog hash change.
- Stage: first run, idempotent rerun, text change, extractor version change,
  `--limit`, `--dry-run`, prune.
- Search: `--skill` resolution/OR, requirements filters, unknown policy,
  combination with location/paging.
- Show: requirements and skills text/JSON.
- Update: requirements runs between fulltext and occupations.

## Docs

- README: stage table row, usage, migration, `ad_requirements`, `ad_skills`,
  `skill_concepts`/`skill_terms`, extraction rules, filter semantics, gold
  metrics and limits.
- AGENTS: stage 5 semantics, requirements vs skills, revision/version, skill
  catalog cache, entry-level policy, no runtime LLM.
- Rename the stage description to "requirements and skills" while keeping the
  command `requirements`.

## Milestones

1. Migration 009: requirements, skills, catalog and meta tables/views.
2. Skill catalog GraphQL client, cache and refresh.
3. Requirements extractor, sections, patterns and tests.
4. Skill matcher, ambiguity rules and enrichment merge; tests.
5. Stage orchestration, incremental, prune, CLI.
6. Run on the corpus.
7. Requirements gold set and scoring; tune.
8. Skills gold set and scoring; tune.
9. `show` requirements/skills sections and JSON.
10. Search `--skill`, `--entry-level`, `--max-experience`, unknown semantics.
11. Add to `update` and `status`; docs.
12. Final `tsc`, tests, manual queries, commit.

## Acceptance criteria

- Every live ad has requirements and skill rows after a full run.
- Idempotent rerun reports 0 candidates; catalog hash unchanged.
- `--skill Java` returns Java ads; `--skill Python` returns Python ads.
- `--entry-level` returns only explicit entry-level ads above threshold.
- Missing requirements never pass a requirements filter unless the unknown flag
  is set.
- Skill false positives (Java/JavaScript, C/C++/C#) are covered by tests.
- `show` explains every requirement and skill with evidence.
- `tsc` clean; tests pass; no real ad text in committed fixtures.
- Requirements and skills filters ship only after their gold targets are met.

## Risks and limits

- 8,080 catalog terms cover most skills, not every niche vendor tool.
- Ambiguous terms (`Go`, `R`, `C`, `Spring`, `React`) will need context rules.
- A skill mention is not a requirement; status must stay distinct.
- The enrichment is model output, not ground truth.
- Requirements are often implicit; absence of text is not evidence.
- The gold sets are LLM-annotated, not human; treat metrics as error analysis.
- Skill extraction is catalog-bound; open-ended term mining is out of scope.
