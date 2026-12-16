import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import {
  log,
  type Stage,
  type StageOptions,
  type StageReport,
} from '../../log.ts';
import {
  extractRequirements,
  type RequirementExtraction,
} from './requirements.ts';
import {
  buildSkillIndex,
  extractSkills,
  type SkillIndex,
  type SkillMatch,
} from './skills.ts';
import {
  createSkillTaxonomyClient,
  ensureSkillCatalog,
  type SkillCatalog,
} from './taxonomy.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const STAGE = 'requirements';
const REQUIREMENTS_VERSION = 'requirements-5';
const SKILLS_VERSION = 'skills-4';
const BATCH_SIZE = 500;
const TEXT_CHARS = 100_000;
const numbers = new Intl.NumberFormat('en-US');

export interface RequirementsDeps {
  dbPath: string;
  tmpDir: string;
  fetchCatalog: () => Promise<SkillCatalog>;
}

interface Candidate {
  id: string;
  headline: string | null;
  briefDescription: string | null;
  documentText: string | null;
  enrichment: unknown;
  revision: string;
  enrichmentHash: string;
  reqAdId: string | null;
  needsRequirements: boolean;
  needsSkills: boolean;
}

interface RequirementRow {
  ad_id: string;
  source_hash: string;
  extractor_version: string;
  requirements_stated: boolean;
  entry_level: boolean;
  entry_level_confidence: number;
  experience_required: boolean | null;
  experience_min_years: number | null;
  experience_max_years: number | null;
  education_level: string | null;
  education_required: boolean | null;
  license_required: boolean | null;
  license_codes: string[];
  languages: unknown;
  certifications: string[];
  required_items: unknown;
  preferred_items: unknown;
  evidence: unknown;
  method: string;
  confidence: number | null;
  flags: string[];
  extracted_at: string;
}

interface SkillRow {
  ad_id: string;
  skill_id: string;
  status: string;
  confidence: number;
  source: string;
  evidence: unknown;
  source_hash: string;
  extractor_version: string;
  extracted_at: string;
}

interface SkillStateRow {
  ad_id: string;
  source_hash: string;
  enrichment_hash: string;
  extractor_version: string;
  catalog_hash: string;
  extracted_at: string;
}

interface PruneCounts {
  requirements: number;
  skills: number;
  states: number;
}

const REQUIREMENT_COLUMNS = `{
  ad_id: 'VARCHAR',
  source_hash: 'VARCHAR',
  extractor_version: 'VARCHAR',
  requirements_stated: 'BOOLEAN',
  entry_level: 'BOOLEAN',
  entry_level_confidence: 'DOUBLE',
  experience_required: 'BOOLEAN',
  experience_min_years: 'INTEGER',
  experience_max_years: 'INTEGER',
  education_level: 'VARCHAR',
  education_required: 'BOOLEAN',
  license_required: 'BOOLEAN',
  license_codes: 'VARCHAR[]',
  languages: 'JSON',
  certifications: 'VARCHAR[]',
  required_items: 'JSON',
  preferred_items: 'JSON',
  evidence: 'JSON',
  method: 'VARCHAR',
  confidence: 'DOUBLE',
  flags: 'VARCHAR[]',
  extracted_at: 'TIMESTAMP'
}`;

const SKILL_COLUMNS = `{
  ad_id: 'VARCHAR',
  skill_id: 'VARCHAR',
  status: 'VARCHAR',
  confidence: 'DOUBLE',
  source: 'VARCHAR',
  evidence: 'JSON',
  source_hash: 'VARCHAR',
  extractor_version: 'VARCHAR',
  extracted_at: 'TIMESTAMP'
}`;

const STATE_COLUMNS = `{
  ad_id: 'VARCHAR',
  source_hash: 'VARCHAR',
  enrichment_hash: 'VARCHAR',
  extractor_version: 'VARCHAR',
  catalog_hash: 'VARCHAR',
  extracted_at: 'TIMESTAMP'
}`;

function candidateSql(limit: number | undefined): string {
  const limitClause = limit === undefined ? '' : `LIMIT ${Math.max(1, Math.floor(limit))}`;
  return `
    WITH base AS (
      SELECT
        a.id,
        a.headline,
        a.brief_description,
        left(d.text, ${TEXT_CHARS}) AS document_text,
        a.text_enrichments_results AS enrichment,
        md5(coalesce(a.text_hash, '') || chr(31) || coalesce(d.content_hash, '')) AS revision,
        md5(coalesce(a.text_enrichments_results::VARCHAR, '')) AS enrichment_hash,
        e.ad_id AS req_ad_id,
        e.source_hash AS req_hash,
        e.extractor_version AS req_version,
        s.ad_id AS skill_ad_id,
        s.source_hash AS skill_hash,
        s.enrichment_hash AS skill_enrichment_hash,
        s.extractor_version AS skill_version,
        s.catalog_hash AS skill_catalog_hash,
        a.valid_through
      FROM ads a
      LEFT JOIN ad_documents d ON d.ad_id = a.id
      LEFT JOIN requirements_extractions e ON e.ad_id = a.id
      LEFT JOIN requirements_skill_state s ON s.ad_id = a.id
    ),
    flags AS (
      SELECT *,
        (req_ad_id IS NULL
         OR req_hash IS DISTINCT FROM revision
         OR req_version IS DISTINCT FROM $requirement_version) AS needs_requirements,
        (skill_ad_id IS NULL
          OR skill_hash IS DISTINCT FROM revision
          OR skill_enrichment_hash IS DISTINCT FROM enrichment_hash
          OR skill_version IS DISTINCT FROM $skill_version
         OR skill_catalog_hash IS DISTINCT FROM $catalog_hash) AS needs_skills
      FROM base
    )
    SELECT * FROM flags
    WHERE $refresh::BOOLEAN OR needs_requirements OR needs_skills
    ORDER BY valid_through ASC NULLS LAST, md5(id)
    ${limitClause}
  `;
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function timestamp(date: Date): string {
  return date.toISOString();
}

function toRequirementRow(
  candidate: Candidate,
  extraction: RequirementExtraction,
  at: string,
): RequirementRow {
  return {
    ad_id: candidate.id,
    source_hash: candidate.revision,
    extractor_version: REQUIREMENTS_VERSION,
    requirements_stated: extraction.requirementsStated,
    entry_level: extraction.entryLevel,
    entry_level_confidence: extraction.entryLevelConfidence,
    experience_required: extraction.experienceRequired,
    experience_min_years: extraction.experienceMinYears,
    experience_max_years: extraction.experienceMaxYears,
    education_level: extraction.educationLevel,
    education_required: extraction.educationRequired,
    license_required: extraction.licenseRequired,
    license_codes: extraction.licenseCodes,
    languages: extraction.languages,
    certifications: extraction.certifications,
    required_items: extraction.requiredItems,
    preferred_items: extraction.preferredItems,
    evidence: extraction.evidence,
    method: extraction.method,
    confidence: extraction.confidence,
    flags: extraction.flags,
    extracted_at: at,
  };
}

function toSkillRow(
  candidate: Candidate,
  match: SkillMatch,
  at: string,
): SkillRow {
  return {
    ad_id: candidate.id,
    skill_id: match.skillId,
    status: match.status,
    confidence: match.confidence,
    source: match.source,
    evidence: { text: match.evidence, section: match.section },
    source_hash: candidate.revision,
    extractor_version: SKILLS_VERSION,
    extracted_at: at,
  };
}

async function loadJson(
  connection: DuckDBConnection,
  tempTable: string,
  file: string,
  columns: string,
): Promise<void> {
  await connection.run(
    `CREATE OR REPLACE TEMP TABLE ${tempTable} AS
     SELECT * FROM read_json($path, format = 'newline_delimited', columns = ${columns})`,
    { path: file },
  );
}

async function flushBatch(
  connection: DuckDBConnection,
  requirements: readonly RequirementRow[],
  skills: readonly SkillRow[],
  states: readonly SkillStateRow[],
  tmpDir: string,
): Promise<void> {
  if (requirements.length === 0 && states.length === 0) {
    return;
  }
  await mkdir(tmpDir, { recursive: true });
  const requirementFile = path.join(tmpDir, `requirements-${randomUUID()}.ndjson`);
  const skillFile = path.join(tmpDir, `requirements-skills-${randomUUID()}.ndjson`);
  const stateFile = path.join(tmpDir, `requirements-state-${randomUUID()}.ndjson`);

  if (requirements.length > 0) {
    await writeFile(
      requirementFile,
      requirements.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  }
  if (skills.length > 0) {
    await writeFile(
      skillFile,
      skills.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  }
  if (states.length > 0) {
    await writeFile(
      stateFile,
      states.map((row) => JSON.stringify(row)).join('\n') + '\n',
    );
  }

  try {
    await connection.run('BEGIN');
    try {
      if (requirements.length > 0) {
        await loadJson(
          connection,
          'requirements_batch',
          requirementFile,
          REQUIREMENT_COLUMNS,
        );
        await connection.run(`
          DELETE FROM requirements_extractions
          WHERE ad_id IN (SELECT ad_id FROM requirements_batch)
        `);
        await connection.run(`
          INSERT INTO requirements_extractions
            (ad_id, source_hash, extractor_version, requirements_stated,
             entry_level, entry_level_confidence, experience_required,
             experience_min_years, experience_max_years, education_level,
             education_required, license_required, license_codes, languages,
             certifications, required_items, preferred_items, evidence,
             method, confidence, flags, extracted_at)
          SELECT ad_id, source_hash, extractor_version, requirements_stated,
                 entry_level, entry_level_confidence, experience_required,
                 experience_min_years, experience_max_years, education_level,
                 education_required, license_required, license_codes, languages,
                 certifications, required_items, preferred_items, evidence,
                 method, confidence, flags, extracted_at
          FROM requirements_batch
        `);
      }

      if (states.length > 0) {
        await loadJson(connection, 'requirements_state_batch', stateFile, STATE_COLUMNS);
        await connection.run(`
          DELETE FROM requirements_skills
          WHERE ad_id IN (SELECT ad_id FROM requirements_state_batch)
        `);
        await connection.run(`
          DELETE FROM requirements_skill_state
          WHERE ad_id IN (SELECT ad_id FROM requirements_state_batch)
        `);
        await connection.run(`
          INSERT INTO requirements_skill_state
            (ad_id, source_hash, enrichment_hash, extractor_version, catalog_hash, extracted_at)
          SELECT ad_id, source_hash, enrichment_hash, extractor_version, catalog_hash, extracted_at
          FROM requirements_state_batch
        `);
      }

      if (skills.length > 0) {
        await loadJson(connection, 'requirements_skill_batch', skillFile, SKILL_COLUMNS);
        await connection.run(`
          INSERT INTO requirements_skills
            (ad_id, skill_id, status, confidence, source, evidence,
             source_hash, extractor_version, extracted_at)
          SELECT ad_id, skill_id, status, confidence, source, evidence,
                 source_hash, extractor_version, extracted_at
          FROM requirements_skill_batch
        `);
      }

      await connection.run('COMMIT');
    } catch (error) {
      try {
        await connection.run('ROLLBACK');
      } catch {
        // The original error matters more.
      }
      throw error;
    }
  } finally {
    await rm(requirementFile, { force: true });
    await rm(skillFile, { force: true });
    await rm(stateFile, { force: true });
  }
}

async function countPrunable(connection: DuckDBConnection): Promise<PruneCounts> {
  const reader = await connection.runAndReadAll(`
    SELECT
      (SELECT count(*) FROM requirements_extractions
       WHERE ad_id NOT IN (SELECT id FROM ads)),
      (SELECT count(*) FROM requirements_skills
       WHERE ad_id NOT IN (SELECT id FROM ads)),
      (SELECT count(*) FROM requirements_skill_state
       WHERE ad_id NOT IN (SELECT id FROM ads))
  `);
  const row = reader.getRows()[0];
  return {
    requirements: Number(row?.[0] ?? 0),
    skills: Number(row?.[1] ?? 0),
    states: Number(row?.[2] ?? 0),
  };
}

async function pruneDeleted(connection: DuckDBConnection): Promise<PruneCounts> {
  const counts = await countPrunable(connection);
  if (counts.requirements === 0 && counts.skills === 0 && counts.states === 0) {
    return counts;
  }
  await connection.run('BEGIN');
  try {
    await connection.run(
      'DELETE FROM requirements_skills WHERE ad_id NOT IN (SELECT id FROM ads)',
    );
    await connection.run(
      'DELETE FROM requirements_skill_state WHERE ad_id NOT IN (SELECT id FROM ads)',
    );
    await connection.run(
      'DELETE FROM requirements_extractions WHERE ad_id NOT IN (SELECT id FROM ads)',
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
  return counts;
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
      // The original error matters more.
    }
    log.error('could not record failed run', {
      error: recordError instanceof Error ? recordError.message : String(recordError),
    });
  }
}

export async function execute(
  options: StageOptions,
  deps: RequirementsDeps,
): Promise<StageReport> {
  const startedAt = new Date();
  const db = await openDb({ path: deps.dbPath });
  try {
    const catalogResult = await ensureSkillCatalog(
      db.connection,
      {
        refresh: options.refreshSkills === true,
        dryRun: options.dryRun,
      },
      {
        fetchCatalog: deps.fetchCatalog,
        tmpDir: deps.tmpDir,
      },
    );
    const catalog = catalogResult.catalog;
    if (catalog === null) {
      throw new Error('skill catalog unavailable');
    }
    if (catalogResult.refreshed) {
      log.info('skill catalog refreshed', {
        concepts: catalog.concepts.length,
        terms: catalog.terms.length,
        pages: catalog.pages,
      });
    } else if (catalogResult.stale) {
      log.warn('skill catalog stale; dry run uses cache', {
        fetchedAt: catalog.fetchedAt,
      });
    }

    const index: SkillIndex = buildSkillIndex(catalog);
    const reader = await db.connection.runAndReadAll(candidateSql(options.limit), {
      requirement_version: REQUIREMENTS_VERSION,
      skill_version: SKILLS_VERSION,
      catalog_hash: catalog.hash,
      refresh: options.refresh === true,
    });
    const candidates: Candidate[] = reader.getRowObjectsJS().map((row) => ({
      id: String(row.id),
      headline: nullable(row.headline),
      briefDescription: nullable(row.brief_description),
      documentText: nullable(row.document_text),
      enrichment: row.enrichment,
      revision: String(row.revision),
      enrichmentHash: String(row.enrichment_hash),
      reqAdId: nullable(row.req_ad_id),
      needsRequirements:
        options.refresh === true || row.needs_requirements === true,
      needsSkills: options.refresh === true || row.needs_skills === true,
    }));

    const adsTotal = Number(
      (await db.connection.runAndReadAll('SELECT count(*) FROM ads')).getRows()[0][0],
    );
    const needsRequirements = candidates.filter(
      (candidate) => candidate.needsRequirements,
    ).length;
    const needsSkills = candidates.filter((candidate) => candidate.needsSkills).length;
    const inserted = candidates.filter((candidate) => candidate.reqAdId === null).length;
    const updated = candidates.length - inserted;

    if (options.dryRun) {
      return {
        snapshot: options.date,
        records: candidates.length,
        inserted: 0,
        updated: 0,
        deleted: 0,
        rejected: 0,
        adsTotal,
        durationMs: Date.now() - startedAt.getTime(),
        metrics: [
          ['candidates', numbers.format(candidates.length)],
          ['requirements', numbers.format(needsRequirements)],
          ['skills', numbers.format(needsSkills)],
          ['catalog', `${numbers.format(catalog.concepts.length)} concepts   ${numbers.format(catalog.terms.length)} terms`],
          ['catalog hash', catalog.hash],
        ],
      };
    }

    let requirementsProcessed = 0;
    let skillsProcessed = 0;
    let entryLevel = 0;
    let skillRows = 0;

    for (let offset = 0; offset < candidates.length; offset += BATCH_SIZE) {
      const batch = candidates.slice(offset, offset + BATCH_SIZE);
      const at = timestamp(new Date());
      const requirementRows: RequirementRow[] = [];
      const skillBatch: SkillRow[] = [];
      const stateBatch: SkillStateRow[] = [];

      for (const candidate of batch) {
        const input = {
          headline: candidate.headline,
          briefDescription: candidate.briefDescription,
          documentText: candidate.documentText,
        };
        if (candidate.needsRequirements) {
          const extraction = extractRequirements(input);
          requirementRows.push(toRequirementRow(candidate, extraction, at));
          requirementsProcessed += 1;
          if (extraction.entryLevel) {
            entryLevel += 1;
          }
        }
        if (candidate.needsSkills) {
          const extraction = extractSkills(
            { ...input, enrichment: candidate.enrichment },
            index,
          );
          for (const match of extraction.skills) {
            skillBatch.push(toSkillRow(candidate, match, at));
          }
          stateBatch.push({
            ad_id: candidate.id,
            source_hash: candidate.revision,
            enrichment_hash: candidate.enrichmentHash,
            extractor_version: SKILLS_VERSION,
            catalog_hash: catalog.hash,
            extracted_at: at,
          });
          skillsProcessed += 1;
          skillRows += extraction.skills.length;
        }
      }

      await flushBatch(
        db.connection,
        requirementRows,
        skillBatch,
        stateBatch,
        deps.tmpDir,
      );
      log.info('processed requirements batch', {
        batch: batch.length,
        requirements: requirementRows.length,
        skills: stateBatch.length,
      });
    }

    const pruned = await pruneDeleted(db.connection);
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

    log.info('extracted requirements', {
      candidates: candidates.length,
      requirements: requirementsProcessed,
      skills: skillsProcessed,
      entryLevel,
      skillRows,
      catalog: catalog.hash,
      prunedRequirements: pruned.requirements,
      prunedStates: pruned.states,
      prunedSkills: pruned.skills,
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
        ['requirements', numbers.format(requirementsProcessed)],
        ['skills', numbers.format(skillsProcessed)],
        ['entry level', numbers.format(entryLevel)],
        ['skill rows', numbers.format(skillRows)],
        ['catalog', `${numbers.format(catalog.concepts.length)} concepts   ${numbers.format(catalog.terms.length)} terms`],
        ['catalog hash', catalog.hash],
        ['pruned', `${numbers.format(pruned.requirements)} req   ${numbers.format(pruned.states)} state   ${numbers.format(pruned.skills)} skills`],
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
  const client = createSkillTaxonomyClient();
  return execute(options, {
    dbPath: DB_PATH,
    tmpDir: TMP_DIR,
    fetchCatalog: () => client.fetchAll(),
  });
};
