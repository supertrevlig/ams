import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import { log, type Stage, type StageOptions, type StageReport } from '../../log.ts';
import {
  assignAd,
  buildTaxonomyIndex,
  type AssignmentMethod,
  type AssignmentResult,
  type ConceptInfo,
  type RelationRow,
  type TaxonomyIndex,
  type TermRow,
} from './assign.ts';
import {
  adEmbeddingText,
  conceptEmbeddingText,
  textHash,
  AD_TEXT_CHARS,
} from './embed.ts';
import {
  createEmbedder,
  EMBEDDING_DIMENSIONS,
} from '../../embedding.ts';
import { createTaxonomyClient, storeTaxonomy, type TaxonomySnapshot } from './taxonomy.ts';
import {
  hasEnrichmentConflict,
  validateAssignment,
  type KnnScores,
} from './validate.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const MODEL_DIR = path.join(DATA_DIR, 'models');
const STAGE = 'occupations';
const BATCH_SIZE = 500;
const TEXT_CHARS = 2_000;
const TAXONOMY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

const numbers = new Intl.NumberFormat('en-US');

const REVIEW_FLAGS = new Set([
  'ambiguous_replacement',
  'unknown_source',
  'label_ambiguous',
  'label_unverified',
  'low_similarity',
  'enrichment_conflict',
  'unresolved',
]);

export interface OccupationsDeps {
  dbPath: string;
  tmpDir: string;
  fetchTaxonomy: () => Promise<TaxonomySnapshot>;
  embedTexts: (texts: readonly string[]) => Promise<number[][]>;
  model: string;
  validate?: boolean;
}

interface CandidateRow {
  id: string;
  revision: string;
  headline: string | null;
  briefDescription: string | null;
  sourceConceptId: string | null;
  sourceName: string | null;
  hasAssignment: boolean;
}

interface EmbeddingCandidateRow {
  id: string;
  cursorKey: string;
  headline: string | null;
  briefDescription: string | null;
  documentText: string | null;
  revision: string;
}

interface AdVectorRow {
  ad_id: string;
  model: string;
  source_hash: string;
  text_hash: string;
  vector: number[];
  created_at: string;
}

interface ConceptVectorRow {
  concept_id: string;
  model: string;
  vector: number[];
  created_at: string;
}

interface StoredAssignment {
  adId: string;
  sourceConceptId: string | null;
  conceptId: string | null;
  method: AssignmentMethod;
  confidence: number | null;
  flags: string[];
  sourceHash: string;
}

interface ValidationSummary {
  changed: number;
  validated: number;
  overridden: number;
  assigned: number;
  review: number;
  lowSimilarity: number;
  conflicts: number;
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function timestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

async function readMeta(connection: DuckDBConnection): Promise<Map<string, string>> {
  const reader = await connection.runAndReadAll('SELECT key, value FROM occupations_meta');
  return new Map(reader.getRows().map(([key, value]) => [String(key), String(value)]));
}

async function recordFailure(
  connection: DuckDBConnection,
  date: string,
  startedAt: Date,
  error: unknown,
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    await connection.run('BEGIN');
    await connection.run(
      `INSERT INTO stage_runs (
         stage, run_date, status, records_raw, inserted, updated, deleted,
         duration_ms, error, started_at, finished_at
       ) VALUES (
         $stage, $date::DATE, 'failed', NULL, NULL, NULL, NULL,
         $duration, $error, $started::TIMESTAMP, $finished::TIMESTAMP
       )`,
      {
        stage: STAGE,
        date,
        duration: Date.now() - startedAt.getTime(),
        error: message,
        started: startedAt.toISOString(),
        finished: new Date().toISOString(),
      },
    );
    await connection.run('COMMIT');
    log.warn('recorded failed run', { date, error: message });
  } catch (recordError) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The connection may already be unusable; the original error matters more.
    }
    log.error('could not record failed run', {
      error: recordError instanceof Error ? recordError.message : String(recordError),
    });
  }
}

async function ensureTaxonomy(
  connection: DuckDBConnection,
  options: StageOptions,
  deps: OccupationsDeps,
): Promise<{ refreshed: boolean; fetchedAt: string | null }> {
  const meta = await readMeta(connection);
  const fetchedAt = meta.get('taxonomy_fetched_at') ?? null;
  const age = fetchedAt === null ? Infinity : Date.now() - Date.parse(fetchedAt);
  const stale = fetchedAt === null || !Number.isFinite(age) || age > TAXONOMY_MAX_AGE_MS;

  if (!stale && options.refreshTaxonomy !== true) {
    return { refreshed: false, fetchedAt };
  }
  if (options.dryRun) {
    if (fetchedAt === null) {
      throw new Error('taxonomy not loaded; run without --dry-run first');
    }
    log.warn('taxonomy is stale, dry run uses the cached snapshot', { fetchedAt });
    return { refreshed: false, fetchedAt };
  }

  const snapshot = await deps.fetchTaxonomy();
  await storeTaxonomy(connection, snapshot, deps.tmpDir);
  log.info('taxonomy loaded', {
    concepts: snapshot.concepts.length,
    terms: snapshot.terms.length,
    pages: snapshot.pages,
  });
  return { refreshed: true, fetchedAt: snapshot.fetchedAt };
}

async function loadIndex(connection: DuckDBConnection): Promise<{
  index: TaxonomyIndex;
  concepts: ConceptInfo[];
  terms: TermRow[];
}> {
  const conceptReader = await connection.runAndReadAll(`
    SELECT concept_id, preferred_label, definition, deprecated, replaced_by,
           ssyk_lvl4, ssyk_label, isco_lvl4, isco_label, occupation_field,
           occupation_field_id
    FROM occupations_concepts
  `);
  const concepts: ConceptInfo[] = conceptReader.getRows().map((row) => ({
    conceptId: String(row[0]),
    preferredLabel: String(row[1]),
    definition: nullable(row[2]),
    deprecated: row[3] === true,
    replacedBy: nullable(row[4]),
    ssykLvl4: nullable(row[5]),
    ssykLabel: nullable(row[6]),
    iscoLvl4: nullable(row[7]),
    iscoLabel: nullable(row[8]),
    occupationField: nullable(row[9]),
    occupationFieldId: nullable(row[10]),
  }));

  const termReader = await connection.runAndReadAll(
    'SELECT concept_id, term, kind FROM occupations_terms',
  );
  const terms: TermRow[] = termReader.getRows().map((row) => ({
    conceptId: String(row[0]),
    term: String(row[1]),
    kind: String(row[2]) as TermRow['kind'],
  }));

  const relationReader = await connection.runAndReadAll(
    "SELECT from_id, relation, to_id FROM occupations_relations WHERE relation = 'substituted_by'",
  );
  const relations: RelationRow[] = relationReader.getRows().map((row) => ({
    fromId: String(row[0]),
    relation: 'substituted_by',
    toId: String(row[2]),
  }));

  return { index: buildTaxonomyIndex(concepts, terms, relations), concepts, terms };
}

// Narrow revisions. Stage 3 no longer rewrites assignments or vectors when
// dates, source JSON key order or link order changes. Assignments follow text,
// document content and the source concept; embeddings follow the exact text
// fed to BGE-M3.
const ASSIGNMENT_REVISION = `md5(
  coalesce(a.text_hash, '') || chr(31) ||
  coalesce(d.content_hash, '') || chr(31) ||
  coalesce(json_extract_string(a.occupation, '$.occupationalCategory.codeValue'), '') || chr(31) ||
  coalesce(json_extract_string(a.occupation, '$.name'), '')
)`;

const EMBEDDING_REVISION = `md5(
  coalesce(a.headline, '') || chr(31) ||
  CASE
    WHEN d.text IS NOT NULL THEN coalesce(d.content_hash, '')
    ELSE md5(coalesce(a.brief_description, ''))
  END
)`;

function candidateSql(limit: number | undefined): string {
  const limitClause = limit === undefined ? '' : `LIMIT ${Math.max(1, Math.floor(limit))}`;
  return `
    SELECT
      a.id,
      ${ASSIGNMENT_REVISION} AS revision,
      a.headline,
      a.brief_description,
      json_extract_string(a.occupation, '$.occupationalCategory.codeValue') AS source_id,
      json_extract_string(a.occupation, '$.name') AS source_name,
      (g.ad_id IS NOT NULL) AS has_assignment
    FROM ads a
    LEFT JOIN ad_documents d ON d.ad_id = a.id
    LEFT JOIN occupations_assignments g ON g.ad_id = a.id
    WHERE $refresh_all::BOOLEAN
       OR g.ad_id IS NULL
       OR g.source_hash IS DISTINCT FROM ${ASSIGNMENT_REVISION}
    ORDER BY a.valid_through ASC NULLS LAST, md5(a.id)
    ${limitClause}
  `;
}

const EMBEDDING_WHERE = `($refresh_embeddings::BOOLEAN
  OR e.ad_id IS NULL
  OR e.model <> $model
  OR e.source_hash IS DISTINCT FROM ${EMBEDDING_REVISION})`;

function embeddingCandidateSql(batch: number): string {
  return `
    SELECT a.id, md5(a.id) AS cursor_key, a.headline, a.brief_description,
           left(d.text, ${AD_TEXT_CHARS}) AS document_text,
           ${EMBEDDING_REVISION} AS revision
    FROM ads a
    LEFT JOIN ad_documents d ON d.ad_id = a.id
    LEFT JOIN occupations_embeddings e ON e.ad_id = a.id
    WHERE ${EMBEDDING_WHERE}
      AND md5(a.id) > $cursor
    ORDER BY md5(a.id)
    LIMIT ${Math.max(1, Math.floor(batch))}
  `;
}

async function readEmbeddingCandidates(
  connection: DuckDBConnection,
  batch: number,
  cursor: string,
  refresh: boolean,
  model: string,
): Promise<EmbeddingCandidateRow[]> {
  const reader = await connection.runAndReadAll(embeddingCandidateSql(batch), {
    refresh_embeddings: refresh,
    model,
    cursor,
  });
  return reader.getRows().map((row) => ({
    id: String(row[0]),
    cursorKey: String(row[1]),
    headline: nullable(row[2]),
    briefDescription: nullable(row[3]),
    documentText: nullable(row[4]),
    revision: String(row[5] ?? ''),
  }));
}

async function countPendingAdEmbeddings(
  connection: DuckDBConnection,
  refresh: boolean,
  model: string,
): Promise<number> {
  const reader = await connection.runAndReadAll(
    `SELECT count(*)
     FROM ads a
     LEFT JOIN ad_documents d ON d.ad_id = a.id
     LEFT JOIN occupations_embeddings e ON e.ad_id = a.id
     WHERE ${EMBEDDING_WHERE}`,
    { refresh_embeddings: refresh, model },
  );
  return Number(reader.getRows()[0][0]);
}

async function loadTexts(
  connection: DuckDBConnection,
  ids: readonly string[],
  tmpDir: string,
): Promise<Map<string, string>> {
  const texts = new Map<string, string>();
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const chunk = ids.slice(offset, offset + BATCH_SIZE);
    const file = path.join(tmpDir, `occupations-text-${randomUUID()}.ndjson`);
    await writeFile(file, chunk.map((id) => JSON.stringify({ ad_id: id })).join('\n') + '\n');
    try {
      await connection.run(
        `CREATE OR REPLACE TEMP TABLE occupations_text_needed AS
         SELECT * FROM read_json($path, format = 'newline_delimited',
                                 columns = { ad_id: 'VARCHAR' })`,
        { path: file },
      );
      const reader = await connection.runAndReadAll(`
        SELECT d.ad_id, left(d.text, ${TEXT_CHARS})
        FROM ad_documents d
        JOIN occupations_text_needed n ON n.ad_id = d.ad_id
        WHERE d.text IS NOT NULL
      `);
      for (const [adId, text] of reader.getRows()) {
        if (typeof text === 'string') {
          texts.set(String(adId), text);
        }
      }
    } finally {
      await rm(file, { force: true });
    }
  }
  return texts;
}

const ASSIGNMENT_COLUMNS = `{
  ad_id: 'VARCHAR',
  source_concept_id: 'VARCHAR',
  concept_id: 'VARCHAR',
  method: 'VARCHAR',
  confidence: 'DOUBLE',
  flags: 'VARCHAR[]',
  source_hash: 'VARCHAR',
  assigned_at: 'TIMESTAMP'
}`;

async function flushAssignments(
  connection: DuckDBConnection,
  results: readonly AssignmentResult[],
  hashes: ReadonlyMap<string, string>,
  tmpDir: string,
): Promise<void> {
  for (let offset = 0; offset < results.length; offset += BATCH_SIZE) {
    const chunk = results.slice(offset, offset + BATCH_SIZE);
    const at = timestamp(new Date());
    const rows = chunk.map((result) => ({
      ad_id: result.adId,
      source_concept_id: result.sourceConceptId,
      concept_id: result.conceptId,
      method: result.method,
      confidence: result.confidence,
      flags: result.flags,
      source_hash: hashes.get(result.adId) ?? '',
      assigned_at: at,
    }));
    const file = path.join(tmpDir, `occupations-assignments-${randomUUID()}.ndjson`);
    await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    try {
      await connection.run('BEGIN');
      await connection.run(
        `CREATE OR REPLACE TEMP TABLE occupations_batch AS
         SELECT * FROM read_json($path, format = 'newline_delimited',
                                 columns = ${ASSIGNMENT_COLUMNS})`,
        { path: file },
      );
      await connection.run(
        `DELETE FROM occupations_assignments
         WHERE ad_id IN (SELECT ad_id FROM occupations_batch)`,
      );
      await connection.run(`
        INSERT INTO occupations_assignments
          (ad_id, source_concept_id, concept_id, method, confidence, flags,
           source_hash, assigned_at)
        SELECT ad_id, source_concept_id, concept_id, method, confidence, flags,
               source_hash, assigned_at
        FROM occupations_batch
      `);
      await connection.run('COMMIT');
    } catch (error) {
      try {
        await connection.run('ROLLBACK');
      } catch {
        // The original error matters more.
      }
      throw error;
    } finally {
      await rm(file, { force: true });
    }
  }
}

const AD_VECTOR_COLUMNS = `{
  ad_id: 'VARCHAR',
  model: 'VARCHAR',
  source_hash: 'VARCHAR',
  text_hash: 'VARCHAR',
  vector: 'FLOAT[]',
  created_at: 'TIMESTAMP'
}`;

async function flushAdVectors(
  connection: DuckDBConnection,
  rows: readonly AdVectorRow[],
  tmpDir: string,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const file = path.join(tmpDir, `occupations-vectors-${randomUUID()}.ndjson`);
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  try {
    await connection.run('BEGIN');
    await connection.run(
      `CREATE OR REPLACE TEMP TABLE occupations_vector_batch AS
       SELECT * FROM read_json($path, format = 'newline_delimited',
                               columns = ${AD_VECTOR_COLUMNS})`,
      { path: file },
    );
    await connection.run(
      `DELETE FROM occupations_embeddings
       WHERE ad_id IN (SELECT ad_id FROM occupations_vector_batch)`,
    );
    await connection.run(`
      INSERT INTO occupations_embeddings
        (ad_id, model, source_hash, text_hash, vector, created_at)
      SELECT ad_id, model, source_hash, text_hash, vector, created_at
      FROM occupations_vector_batch
    `);
    await connection.run('COMMIT');
  } catch (error) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The original error matters more.
    }
    throw error;
  } finally {
    await rm(file, { force: true });
  }
}

const CONCEPT_VECTOR_COLUMNS = `{
  concept_id: 'VARCHAR',
  model: 'VARCHAR',
  vector: 'FLOAT[]',
  created_at: 'TIMESTAMP'
}`;

async function flushConceptVectors(
  connection: DuckDBConnection,
  rows: readonly ConceptVectorRow[],
  tmpDir: string,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  const file = path.join(tmpDir, `occupations-concept-vectors-${randomUUID()}.ndjson`);
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  try {
    await connection.run('BEGIN');
    await connection.run(
      `CREATE OR REPLACE TEMP TABLE occupations_concept_batch AS
       SELECT * FROM read_json($path, format = 'newline_delimited',
                               columns = ${CONCEPT_VECTOR_COLUMNS})`,
      { path: file },
    );
    await connection.run(`
      INSERT INTO occupations_concept_staging (concept_id, model, vector, created_at)
      SELECT concept_id, model, vector, created_at FROM occupations_concept_batch
    `);
    await connection.run('COMMIT');
  } catch (error) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The original error matters more.
    }
    throw error;
  } finally {
    await rm(file, { force: true });
  }
}

function conceptEmbeddingsNeeded(
  meta: ReadonlyMap<string, string>,
  activeCount: number,
  existingCount: number,
  model: string,
  refresh: boolean,
): boolean {
  if (refresh) {
    return true;
  }
  if (meta.get('embedding_model') !== model) {
    return true;
  }
  if (meta.get('concept_embeddings_taxonomy') !== (meta.get('taxonomy_fetched_at') ?? '')) {
    return true;
  }
  return existingCount !== activeCount;
}

async function ensureConceptEmbeddings(
  connection: DuckDBConnection,
  concepts: readonly ConceptInfo[],
  terms: readonly TermRow[],
  meta: Map<string, string>,
  deps: OccupationsDeps,
  tmpDir: string,
  refresh: boolean,
): Promise<{ created: number; total: number }> {
  const active = concepts.filter((concept) => !concept.deprecated);
  const existingReader = await connection.runAndReadAll(
    'SELECT count(*) FROM occupations_concept_embeddings',
  );
  const existing = Number(existingReader.getRows()[0][0]);
  const needed = conceptEmbeddingsNeeded(meta, active.length, existing, deps.model, refresh);
  if (!needed) {
    return { created: 0, total: existing };
  }

  const byConcept = new Map<string, TermRow[]>();
  for (const term of terms) {
    const list = byConcept.get(term.conceptId) ?? [];
    list.push(term);
    byConcept.set(term.conceptId, list);
  }

  log.info('embedding concepts', { concepts: active.length, model: deps.model });
  const at = timestamp(new Date());
  await connection.run(`
    CREATE OR REPLACE TEMP TABLE occupations_concept_staging AS
    SELECT concept_id, model, vector, created_at
    FROM occupations_concept_embeddings WHERE false
  `);

  for (let offset = 0; offset < active.length; offset += BATCH_SIZE) {
    const batch = active.slice(offset, offset + BATCH_SIZE);
    const texts = batch.map((concept) => {
      const conceptTerms = byConcept.get(concept.conceptId) ?? [];
      return conceptEmbeddingText({
        preferredLabel: concept.preferredLabel,
        definition: concept.definition,
        alternatives: conceptTerms
          .filter((term) => term.kind === 'alternative')
          .map((term) => term.term),
        jobTitles: conceptTerms
          .filter((term) => term.kind === 'job_title')
          .map((term) => term.term),
      });
    });
    const vectors = await deps.embedTexts(texts);
    if (vectors.length !== batch.length) {
      throw new Error(`concept embedding count mismatch: ${vectors.length} of ${batch.length}`);
    }
    for (const vector of vectors) {
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`concept vector has ${vector.length} dimensions`);
      }
    }
    const rows: ConceptVectorRow[] = batch.map((concept, position) => ({
      concept_id: concept.conceptId,
      model: deps.model,
      vector: vectors[position],
      created_at: at,
    }));
    await flushConceptVectors(connection, rows, tmpDir);
  }

  await connection.run('BEGIN');
  try {
    await connection.run('DELETE FROM occupations_concept_embeddings');
    await connection.run(`
      INSERT INTO occupations_concept_embeddings (concept_id, model, vector, created_at)
      SELECT concept_id, model, vector, created_at FROM occupations_concept_staging
    `);
    await connection.run(
      `INSERT OR REPLACE INTO occupations_meta (key, value) VALUES
        ('embedding_model', $model),
        ('embedding_dimensions', $dimensions),
        ('concept_embeddings_taxonomy', $taxonomy)`,
      {
        model: deps.model,
        dimensions: String(EMBEDDING_DIMENSIONS),
        taxonomy: meta.get('taxonomy_fetched_at') ?? '',
      },
    );
    await connection.run('COMMIT');
  } catch (error) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The original error matters more.
    }
    throw error;
  }

  return { created: active.length, total: active.length };
}

async function embedAds(
  connection: DuckDBConnection,
  options: StageOptions,
  deps: OccupationsDeps,
): Promise<number> {
  const refresh = options.refreshEmbeddings === true;
  const cap = options.limit ?? Number.POSITIVE_INFINITY;
  let embedded = 0;
  let cursor = '';

  while (embedded < cap) {
    const batch = Math.min(BATCH_SIZE, cap - embedded);
    const rows = await readEmbeddingCandidates(connection, batch, cursor, refresh, deps.model);
    if (rows.length === 0) {
      break;
    }

    const texts = rows.map((row) =>
      adEmbeddingText(row.headline, row.briefDescription, row.documentText),
    );
    const vectors = await deps.embedTexts(texts);
    if (vectors.length !== rows.length) {
      throw new Error(`embedding count mismatch: ${vectors.length} of ${rows.length}`);
    }
    for (const vector of vectors) {
      if (vector.length !== EMBEDDING_DIMENSIONS) {
        throw new Error(`ad vector has ${vector.length} dimensions`);
      }
    }

    const at = timestamp(new Date());
    await flushAdVectors(
      connection,
      rows.map((row, position) => ({
        ad_id: row.id,
        model: deps.model,
        source_hash: row.revision,
        text_hash: textHash(texts[position]),
        vector: vectors[position],
        created_at: at,
      })),
      deps.tmpDir,
    );

    embedded += rows.length;
    cursor = rows[rows.length - 1].cursorKey;
    log.info('embedded ads', { batch: rows.length, total: embedded });
  }

  return embedded;
}

function listItems(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  const items = (value as { items?: unknown }).items;
  return Array.isArray(items) ? items.map(String) : [];
}

async function pruneDeletedAds(connection: DuckDBConnection): Promise<void> {
  await connection.run('BEGIN');
  try {
    await connection.run(
      'DELETE FROM occupations_assignments WHERE ad_id NOT IN (SELECT id FROM ads)',
    );
    await connection.run(
      'DELETE FROM occupations_embeddings WHERE ad_id NOT IN (SELECT id FROM ads)',
    );
    await connection.run('COMMIT');
  } catch (error) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The original error matters more.
    }
    throw error;
  }
}

async function loadStoredAssignments(
  connection: DuckDBConnection,
): Promise<Map<string, StoredAssignment>> {
  const reader = await connection.runAndReadAll(`
    SELECT ad_id, source_concept_id, concept_id, method, confidence, flags, source_hash
    FROM occupations_assignments
  `);
  const assignments = new Map<string, StoredAssignment>();
  for (const [adId, sourceConceptId, conceptId, method, confidence, flags, sourceHash] of reader.getRows()) {
    const id = String(adId);
    assignments.set(id, {
      adId: id,
      sourceConceptId: nullable(sourceConceptId),
      conceptId: nullable(conceptId),
      method: String(method) as AssignmentMethod,
      confidence: confidence === null ? null : Number(confidence),
      flags: listItems(flags),
      sourceHash: String(sourceHash ?? ''),
    });
  }
  return assignments;
}

async function loadSimilarities(
  connection: DuckDBConnection,
): Promise<Map<string, number>> {
  const reader = await connection.runAndReadAll(`
    SELECT a.ad_id, list_cosine_similarity(e.vector, c.vector) AS sim
    FROM occupations_assignments a
    JOIN occupations_embeddings e ON e.ad_id = a.ad_id
    JOIN occupations_concept_embeddings c ON c.concept_id = a.concept_id
    WHERE a.concept_id IS NOT NULL
  `);
  const similarities = new Map<string, number>();
  for (const [adId, sim] of reader.getRows()) {
    similarities.set(String(adId), Number(sim));
  }
  return similarities;
}

async function loadKnn(connection: DuckDBConnection): Promise<Map<string, KnnScores>> {
  await connection.run(`
    CREATE OR REPLACE TEMP TABLE occupations_knn AS
    WITH targets AS (
      SELECT a.ad_id, e.vector
      FROM occupations_assignments a
      JOIN occupations_embeddings e ON e.ad_id = a.ad_id
      WHERE a.method IN ('label', 'unresolved')
         OR list_contains(a.flags, 'ambiguous_replacement')
    ), ranked AS (
      SELECT t.ad_id, c.concept_id,
             list_cosine_similarity(t.vector, c.vector) AS score,
             row_number() OVER (
               PARTITION BY t.ad_id
               ORDER BY list_cosine_similarity(t.vector, c.vector) DESC
             ) AS rk
      FROM targets t CROSS JOIN occupations_concept_embeddings c
    )
    SELECT ad_id,
           max(concept_id) FILTER (WHERE rk = 1) AS top1,
           max(score) FILTER (WHERE rk = 1) AS score1,
           max(concept_id) FILTER (WHERE rk = 2) AS top2,
           max(score) FILTER (WHERE rk = 2) AS score2
    FROM ranked WHERE rk <= 2 GROUP BY 1
  `);
  const reader = await connection.runAndReadAll(
    'SELECT ad_id, top1, score1, top2, score2 FROM occupations_knn',
  );
  const knn = new Map<string, KnnScores>();
  for (const [adId, top1, score1, top2, score2] of reader.getRows()) {
    knn.set(String(adId), {
      top1: String(top1),
      top2: nullable(top2),
      score1: Number(score1),
      score2: score2 === null ? null : Number(score2),
    });
  }
  return knn;
}

interface EnrichmentLabel {
  label: string;
  prediction: number;
}

async function loadEnrichmentLabels(
  connection: DuckDBConnection,
): Promise<Map<string, EnrichmentLabel>> {
  const reader = await connection.runAndReadAll(`
    SELECT a.id,
           json_extract_string(a.text_enrichments_results,
             '$.enriched_result.enriched_candidates.occupations[0].concept_label'),
           json_extract_string(a.text_enrichments_results,
             '$.enriched_result.enriched_candidates.occupations[0].prediction')::DOUBLE
    FROM ads a
  `);
  const labels = new Map<string, EnrichmentLabel>();
  for (const [adId, label, prediction] of reader.getRows()) {
    if (typeof label === 'string' && label.length > 0) {
      labels.set(String(adId), {
        label,
        prediction: prediction === null ? 0 : Number(prediction),
      });
    }
  }
  return labels;
}

function sameFlags(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((flag, index) => flag === b[index]);
}

function differs(left: AssignmentResult, right: StoredAssignment): boolean {
  return (
    left.conceptId !== right.conceptId ||
    left.method !== right.method ||
    left.confidence !== right.confidence ||
    !sameFlags(left.flags, right.flags)
  );
}

async function validateAssignments(
  connection: DuckDBConnection,
  index: TaxonomyIndex,
  tmpDir: string,
): Promise<ValidationSummary> {
  const stored = await loadStoredAssignments(connection);
  const summary: ValidationSummary = {
    changed: 0,
    validated: 0,
    overridden: 0,
    assigned: 0,
    review: 0,
    lowSimilarity: 0,
    conflicts: 0,
  };
  if (stored.size === 0) {
    return summary;
  }

  const similarities = await loadSimilarities(connection);
  const knn = await loadKnn(connection);
  const enrichment = await loadEnrichmentLabels(connection);
  const changed: AssignmentResult[] = [];
  const hashes = new Map<string, string>();

  for (const current of stored.values()) {
    const enrichmentInfo = enrichment.get(current.adId);
    const provisional =
      current.method === 'label' || current.flags.includes('ambiguous_replacement');
    const conflict =
      provisional &&
      enrichmentInfo !== undefined &&
      enrichmentInfo.prediction >= 0.5 &&
      hasEnrichmentConflict(index, current.conceptId, enrichmentInfo.label);
    const validated = validateAssignment(
      {
        adId: current.adId,
        sourceConceptId: current.sourceConceptId,
        conceptId: current.conceptId,
        method: current.method,
        confidence: current.confidence,
        flags: current.flags,
      },
      similarities.get(current.adId) ?? null,
      conflict,
      knn.get(current.adId) ?? null,
    );

    if (validated.outcome === 'validated') {
      summary.validated += 1;
    } else if (validated.outcome === 'overridden') {
      summary.overridden += 1;
    } else if (validated.outcome === 'assigned') {
      summary.assigned += 1;
    }
    if (validated.assignment.flags.includes('low_similarity')) {
      summary.lowSimilarity += 1;
    }
    if (validated.assignment.flags.includes('enrichment_conflict')) {
      summary.conflicts += 1;
    }
    if (validated.assignment.flags.some((flag) => REVIEW_FLAGS.has(flag))) {
      summary.review += 1;
    }
    if (differs(validated.assignment, current)) {
      changed.push(validated.assignment);
      hashes.set(current.adId, current.sourceHash);
    }
  }

  summary.changed = changed.length;
  await flushAssignments(connection, changed, hashes, tmpDir);
  return summary;
}

export async function execute(
  options: StageOptions,
  deps: OccupationsDeps,
): Promise<StageReport> {
  const startedAt = new Date();
  const db = await openDb({ path: deps.dbPath });
  try {
    const taxonomy = await ensureTaxonomy(db.connection, options, deps);
    const { index, concepts, terms } = await loadIndex(db.connection);

    const refreshAll =
      taxonomy.refreshed || options.refreshTaxonomy === true || options.refresh === true;
    const reader = await db.connection.runAndReadAll(candidateSql(options.limit), {
      refresh_all: refreshAll,
    });
    const candidates: CandidateRow[] = reader.getRows().map((row) => ({
      id: String(row[0]),
      revision: String(row[1] ?? ''),
      headline: nullable(row[2]),
      briefDescription: nullable(row[3]),
      sourceConceptId: nullable(row[4]),
      sourceName: nullable(row[5]),
      hasAssignment: row[6] === true,
    }));

    const results: AssignmentResult[] = [];
    const textNeeded: CandidateRow[] = [];
    for (const candidate of candidates) {
      const result = assignAd(index, {
        adId: candidate.id,
        headline: candidate.headline,
        briefDescription: candidate.briefDescription,
        sourceConceptId: candidate.sourceConceptId,
        sourceName: candidate.sourceName,
        text: null,
        sourceHash: candidate.revision,
      });
      results.push(result);
      if (result.method === 'unresolved') {
        textNeeded.push(candidate);
      }
    }

    if (textNeeded.length > 0) {
      const texts = await loadTexts(
        db.connection,
        textNeeded.map((candidate) => candidate.id),
        deps.tmpDir,
      );
      const resultIndex = new Map(results.map((result, position) => [result.adId, position]));
      for (const candidate of textNeeded) {
        const text = texts.get(candidate.id) ?? null;
        if (text === null) {
          continue;
        }
        const result = assignAd(index, {
          adId: candidate.id,
          headline: candidate.headline,
          briefDescription: candidate.briefDescription,
          sourceConceptId: candidate.sourceConceptId,
          sourceName: candidate.sourceName,
          text,
          sourceHash: candidate.revision,
        });
        const target = resultIndex.get(candidate.id);
        if (target !== undefined) {
          results[target] = result;
        }
      }
    }

    const counts = {
      source: results.filter((result) => result.method === 'source').length,
      remapped: results.filter((result) => result.method === 'source_remapped').length,
      label: results.filter((result) => result.method === 'label').length,
      unresolved: results.filter((result) => result.method === 'unresolved').length,
      review: results.filter((result) => result.flags.some((flag) => REVIEW_FLAGS.has(flag))).length,
    };

    let assignedWithoutSsyk = 0;
    for (const result of results) {
      if (result.conceptId === null) {
        continue;
      }
      const concept = index.concepts.get(result.conceptId);
      if (concept !== undefined && concept.ssykLvl4 === null) {
        assignedWithoutSsyk += 1;
      }
    }

    const activeConcepts = concepts.filter((concept) => !concept.deprecated).length;
    const meta = await readMeta(db.connection);
    const conceptExistingReader = await db.connection.runAndReadAll(
      'SELECT count(*) FROM occupations_concept_embeddings',
    );
    const conceptExisting = Number(conceptExistingReader.getRows()[0][0]);
    const conceptNeeded = conceptEmbeddingsNeeded(
      meta,
      activeConcepts,
      conceptExisting,
      deps.model,
      options.refreshEmbeddings === true,
    );

    if (options.dryRun) {
      const pending = await countPendingAdEmbeddings(
        db.connection,
        options.refreshEmbeddings === true,
        deps.model,
      );
      const toEmbed =
        options.limit === undefined ? pending : Math.min(options.limit, pending);
      log.info('dry run: resolved candidates', {
        candidates: candidates.length,
        documents: results.length,
        toEmbed,
        conceptNeeded,
      });
      return {
        snapshot: options.date,
        records: candidates.length,
        inserted: 0,
        updated: 0,
        deleted: 0,
        rejected: 0,
        adsTotal: Number(
          (await db.connection.runAndReadAll('SELECT count(*) FROM ads')).getRows()[0][0],
        ),
        durationMs: Date.now() - startedAt.getTime(),
        metrics: [
          ['taxonomy', `${numbers.format(index.concepts.size)} concepts   ${numbers.format(terms.length)} terms`],
          ['source', numbers.format(counts.source)],
          ['remapped', numbers.format(counts.remapped)],
          ['label', numbers.format(counts.label)],
          ['unresolved', numbers.format(counts.unresolved)],
          ['review', numbers.format(counts.review)],
          ['to embed', `${numbers.format(toEmbed)} ads   ${conceptNeeded ? numbers.format(activeConcepts) : '0'} concepts`],
        ],
      };
    }

    let inserted = 0;
    let updated = 0;
    const hashes = new Map(candidates.map((candidate) => [candidate.id, candidate.revision]));
    await flushAssignments(db.connection, results, hashes, deps.tmpDir);
    inserted = candidates.filter((candidate) => !candidate.hasAssignment).length;
    updated = candidates.length - inserted;

    const conceptResult = await ensureConceptEmbeddings(
      db.connection,
      concepts,
      terms,
      meta,
      deps,
      deps.tmpDir,
      options.refreshEmbeddings === true,
    );
    const embedded = await embedAds(db.connection, options, deps);
    const validation =
      deps.validate === false
        ? {
            changed: 0,
            validated: 0,
            overridden: 0,
            assigned: 0,
            review: counts.review,
            lowSimilarity: 0,
            conflicts: 0,
          }
        : await validateAssignments(db.connection, index, deps.tmpDir);

    await pruneDeletedAds(db.connection);

    const vectorReader = await db.connection.runAndReadAll(
      'SELECT count(*) FROM occupations_embeddings',
    );
    const vectorTotal = Number(vectorReader.getRows()[0][0]);

    const durationMs = Date.now() - startedAt.getTime();
    await db.connection.run(
      `INSERT INTO stage_runs (
         stage, run_date, status, records_raw, inserted, updated, deleted,
         duration_ms, error, started_at, finished_at
       ) VALUES (
         $stage, $date::DATE, 'success', $records, $inserted, $updated, 0,
         $duration, NULL, $started::TIMESTAMP, $finished::TIMESTAMP
       )`,
      {
        stage: STAGE,
        date: options.date,
        records: candidates.length,
        inserted,
        updated,
        duration: durationMs,
        started: startedAt.toISOString(),
        finished: new Date().toISOString(),
      },
    );

    const adsTotal = Number(
      (await db.connection.runAndReadAll('SELECT count(*) FROM ads')).getRows()[0][0],
    );

    log.info('assigned occupations', {
      candidates: candidates.length,
      ...counts,
      assignedWithoutSsyk,
      embedded,
      vectors: vectorTotal,
      conceptsEmbedded: conceptResult.total,
      ...validation,
    });

    return {
      snapshot: options.date,
      records: candidates.length,
      inserted,
      updated,
      deleted: 0,
      rejected: 0,
      adsTotal,
      durationMs,
      metrics: [
        ['taxonomy', `${numbers.format(index.concepts.size)} concepts   ${numbers.format(terms.length)} terms`],
        ['active', numbers.format(activeConcepts)],
        ['source', numbers.format(counts.source)],
        ['remapped', numbers.format(counts.remapped)],
        ['label', numbers.format(counts.label)],
        ['unresolved', numbers.format(counts.unresolved)],
        ['review', numbers.format(validation.review)],
        ['no ssyk', numbers.format(assignedWithoutSsyk)],
        ['embedded', numbers.format(embedded)],
        ['vectors', numbers.format(vectorTotal)],
        ['concepts', numbers.format(conceptResult.total)],
        ['validated', numbers.format(validation.validated)],
        ['overridden', numbers.format(validation.overridden)],
        ['assigned', numbers.format(validation.assigned)],
        ['low sim', numbers.format(validation.lowSimilarity)],
        ['conflicts', numbers.format(validation.conflicts)],
        ['changed', numbers.format(validation.changed)],
      ],
    };
  } catch (error) {
    await recordFailure(db.connection, options.date, startedAt, error);
    throw error;
  } finally {
    db.close();
  }
}

export const run: Stage = async (options: StageOptions): Promise<StageReport> => {
  const client = createTaxonomyClient();
  const embedder = createEmbedder({ cacheDir: MODEL_DIR });
  return execute(options, {
    dbPath: DB_PATH,
    tmpDir: TMP_DIR,
    fetchTaxonomy: () => client.fetchAll(),
    embedTexts: (texts) => embedder.embed(texts),
    model: embedder.model,
  });
};
