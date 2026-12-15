import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import { log, type Stage, type StageOptions, type StageReport } from '../../log.ts';
import {
  assignAd,
  buildTaxonomyIndex,
  type AssignmentResult,
  type ConceptInfo,
  type RelationRow,
  type TaxonomyIndex,
  type TermRow,
} from './assign.ts';
import {
  adEmbeddingText,
  conceptEmbeddingText,
  createEmbedder,
  textHash,
  AD_TEXT_CHARS,
  EMBEDDING_DIMENSIONS,
} from './embed.ts';
import { createTaxonomyClient, storeTaxonomy, type TaxonomySnapshot } from './taxonomy.ts';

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
}

interface CandidateRow {
  id: string;
  canonicalHash: string;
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
  canonicalHash: string;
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

function candidateSql(limit: number | undefined): string {
  const limitClause = limit === undefined ? '' : `LIMIT ${Math.max(1, Math.floor(limit))}`;
  return `
    SELECT
      a.id,
      a.canonical_hash,
      a.headline,
      a.brief_description,
      json_extract_string(a.occupation, '$.occupationalCategory.codeValue') AS source_id,
      json_extract_string(a.occupation, '$.name') AS source_name,
      (g.ad_id IS NOT NULL) AS has_assignment
    FROM ads a
    LEFT JOIN occupations_assignments g ON g.ad_id = a.id
    WHERE $refresh_all::BOOLEAN
       OR g.ad_id IS NULL
       OR g.source_hash <> a.canonical_hash
    ORDER BY a.valid_through ASC NULLS LAST, md5(a.id)
    ${limitClause}
  `;
}

const EMBEDDING_WHERE = `($refresh_embeddings::BOOLEAN
  OR e.ad_id IS NULL
  OR e.model <> $model
  OR e.source_hash IS DISTINCT FROM a.canonical_hash)`;

function embeddingCandidateSql(batch: number): string {
  return `
    SELECT a.id, md5(a.id) AS cursor_key, a.headline, a.brief_description,
           left(d.text, ${AD_TEXT_CHARS}) AS document_text, a.canonical_hash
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
    canonicalHash: String(row[5] ?? ''),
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
    await connection.run(
      `DELETE FROM occupations_concept_embeddings
       WHERE concept_id IN (SELECT concept_id FROM occupations_concept_batch)`,
    );
    await connection.run(`
      INSERT INTO occupations_concept_embeddings (concept_id, model, vector, created_at)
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

  const texts = active.map((concept) => {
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

  log.info('embedding concepts', { concepts: texts.length, model: deps.model });
  const vectors = await deps.embedTexts(texts);
  if (vectors.length !== texts.length) {
    throw new Error(`concept embedding count mismatch: ${vectors.length} of ${texts.length}`);
  }
  for (const vector of vectors) {
    if (vector.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`concept vector has ${vector.length} dimensions`);
    }
  }

  const at = timestamp(new Date());
  await connection.run('BEGIN');
  try {
    await connection.run('DELETE FROM occupations_concept_embeddings');
    await connection.run('COMMIT');
  } catch (error) {
    await connection.run('ROLLBACK');
    throw error;
  }

  for (let offset = 0; offset < active.length; offset += BATCH_SIZE) {
    const rows: ConceptVectorRow[] = [];
    for (let position = offset; position < Math.min(active.length, offset + BATCH_SIZE); position++) {
      rows.push({
        concept_id: active[position].conceptId,
        model: deps.model,
        vector: vectors[position],
        created_at: at,
      });
    }
    await flushConceptVectors(connection, rows, tmpDir);
  }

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
        source_hash: row.canonicalHash,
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
      canonicalHash: String(row[1] ?? ''),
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
        sourceHash: candidate.canonicalHash,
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
          sourceHash: candidate.canonicalHash,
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
    const hashes = new Map(candidates.map((candidate) => [candidate.id, candidate.canonicalHash]));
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
        ['review', numbers.format(counts.review)],
        ['no ssyk', numbers.format(assignedWithoutSsyk)],
        ['embedded', numbers.format(embedded)],
        ['vectors', numbers.format(vectorTotal)],
        ['concepts', numbers.format(conceptResult.total)],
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
