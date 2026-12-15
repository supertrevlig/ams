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
import { createTaxonomyClient, storeTaxonomy, type TaxonomySnapshot } from './taxonomy.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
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

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function timestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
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
  const reader = await connection.runAndReadAll(
    "SELECT value FROM occupations_meta WHERE key = 'taxonomy_fetched_at'",
  );
  const row = reader.getRows()[0];
  const fetchedAt = row === undefined ? null : nullable(row[0]);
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

async function loadIndex(
  connection: DuckDBConnection,
): Promise<{ index: TaxonomyIndex; terms: number }> {
  const conceptReader = await connection.runAndReadAll(`
    SELECT concept_id, preferred_label, deprecated, replaced_by, ssyk_lvl4, ssyk_label,
           isco_lvl4, isco_label, occupation_field, occupation_field_id
    FROM occupations_concepts
  `);
  const concepts: ConceptInfo[] = conceptReader.getRows().map((row) => ({
    conceptId: String(row[0]),
    preferredLabel: String(row[1]),
    deprecated: row[2] === true,
    replacedBy: nullable(row[3]),
    ssykLvl4: nullable(row[4]),
    ssykLabel: nullable(row[5]),
    iscoLvl4: nullable(row[6]),
    iscoLabel: nullable(row[7]),
    occupationField: nullable(row[8]),
    occupationFieldId: nullable(row[9]),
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

  return { index: buildTaxonomyIndex(concepts, terms, relations), terms: terms.length };
}

function candidateSql(limit: number | undefined): string {
  const limitClause =
    limit === undefined ? '' : `LIMIT ${Math.max(1, Math.floor(limit))}`;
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

export async function execute(
  options: StageOptions,
  deps: OccupationsDeps,
): Promise<StageReport> {
  const startedAt = new Date();
  const db = await openDb({ path: deps.dbPath });
  try {
    const taxonomy = await ensureTaxonomy(db.connection, options, deps);
    const { index, terms } = await loadIndex(db.connection);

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

    let inserted = 0;
    let updated = 0;
    if (!options.dryRun) {
      const hashes = new Map(candidates.map((candidate) => [candidate.id, candidate.canonicalHash]));
      await flushAssignments(db.connection, results, hashes, deps.tmpDir);
      inserted = candidates.filter((candidate) => !candidate.hasAssignment).length;
      updated = candidates.length - inserted;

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
    }

    const total = await db.connection.runAndReadAll('SELECT count(*) FROM ads');
    const adsTotal = Number(total.getRows()[0][0]);
    const durationMs = Date.now() - startedAt.getTime();
    const activeConcepts = [...index.concepts.values()].filter((concept) => !concept.deprecated).length;

    log.info('assigned occupations', {
      candidates: candidates.length,
      ...counts,
      assignedWithoutSsyk,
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
        [
          'taxonomy',
          `${numbers.format(index.concepts.size)} concepts   ${numbers.format(terms)} terms`,
        ],
        ['active', numbers.format(activeConcepts)],
        ['source', numbers.format(counts.source)],
        ['remapped', numbers.format(counts.remapped)],
        ['label', numbers.format(counts.label)],
        ['unresolved', numbers.format(counts.unresolved)],
        ['review', numbers.format(counts.review)],
        ['no ssyk', numbers.format(assignedWithoutSsyk)],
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
  return execute(options, {
    dbPath: DB_PATH,
    tmpDir: TMP_DIR,
    fetchTaxonomy: () => client.fetchAll(),
  });
};
