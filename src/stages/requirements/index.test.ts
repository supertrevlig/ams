import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import type { StageReport } from '../../log.ts';
import { execute, type RequirementsDeps } from './index.ts';
import {
  normalizeSkillTerm,
  skillCatalogHash,
  type SkillCatalog,
  type SkillConceptRow,
  type SkillTermRow,
} from './taxonomy.ts';

interface Env {
  dir: string;
  dbPath: string;
  tmpDir: string;
}

async function makeEnv(): Promise<Env> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-requirements-'));
  return {
    dir,
    dbPath: path.join(dir, 'test.duckdb'),
    tmpDir: path.join(dir, 'tmp'),
  };
}

function concept(id: string, label: string, alias: string): SkillConceptRow {
  return {
    concept_id: id,
    preferred_label: label,
    definition: label,
    deprecated: false,
    replaced_by: null,
  };
}

function catalog(withPython: boolean): SkillCatalog {
  const concepts = [concept('java', 'Java, programmeringsspråk', 'Java')];
  if (withPython) {
    concepts.push(concept('python', 'Python, programmeringsspråk', 'Python'));
  }
  const terms: SkillTermRow[] = [];
  for (const entry of concepts) {
    terms.push({
      concept_id: entry.concept_id,
      term: entry.preferred_label,
      kind: 'preferred',
      normalized: normalizeSkillTerm(entry.preferred_label),
    });
    terms.push({
      concept_id: entry.concept_id,
      term: entry.concept_id === 'java' ? 'Java' : 'Python',
      kind: 'alternative',
      normalized: normalizeSkillTerm(entry.concept_id === 'java' ? 'Java' : 'Python'),
    });
  }
  return {
    concepts,
    terms,
    pages: 1,
    fetchedAt: withPython ? '2026-12-16T11:00:00Z' : '2026-12-16T10:00:00Z',
    source: 'test',
    hash: skillCatalogHash(concepts, terms),
  };
}

async function seed(env: Env): Promise<void> {
  const db = await openDb({ path: env.dbPath });
  try {
    await db.connection.run(`
      INSERT INTO ingest_ads
        (id, headline, canonical_hash, text_hash, first_seen_snapshot,
         last_seen_snapshot, valid_through)
      VALUES
        ('ad-entry', 'Butiksäljare', 'h1', 't1', DATE '2026-12-15',
         DATE '2026-12-15', DATE '2026-12-31'),
        ('ad-java', 'Javautvecklare', 'h2', 't2', DATE '2026-12-15',
         DATE '2026-12-15', DATE '2026-12-31');

      INSERT INTO fulltext_targets
        (ad_id, doc_key, kind, target_url, source_canonical_hash,
         source_resolution_hash, resolved_at)
      VALUES
        ('ad-entry', 'pb:1', 'platsbanken', 'https://example.test/1', 'h1', 'r1',
         TIMESTAMP '2026-12-16 00:40:00'),
        ('ad-java', 'pb:2', 'platsbanken', 'https://example.test/2', 'h2', 'r2',
         TIMESTAMP '2026-12-16 00:40:00');

      INSERT INTO fulltext_documents
        (doc_key, kind, source_url, status, fetched_at, content_hash, text)
      VALUES
        ('pb:1', 'platsbanken', 'https://example.test/1', 'ok',
         TIMESTAMP '2026-12-16 00:41:00', 'c1',
         'Ingen erfarenhet krävs. Vi utbildar dig.'),
        ('pb:2', 'platsbanken', 'https://example.test/2', 'ok',
         TIMESTAMP '2026-12-16 00:41:00', 'c2',
         'Krav: Java och 3 års erfarenhet. Körkort B.');
    `);
  } finally {
    db.close();
  }
}

function metric(report: StageReport, label: string): string | undefined {
  return report.metrics?.find(([key]) => key === label)?.[1];
}

test('restarts after a committed catalog and extraction batch', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const options = { date: '2026-12-16', dryRun: false };
    const base: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(false),
    };
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'catalog') throw new Error('after catalog commit');
      },
    }), /after catalog commit/);
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'batch') throw new Error('after extraction commit');
      },
    }), /after extraction commit/);

    const db = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await db.connection.runAndReadAll(
        'SELECT count(*) FROM ad_requirements',
      )).getRows()[0][0]), 2);
      assert.equal(Number((await db.connection.runAndReadAll(
        'SELECT count(*) FROM requirements_skill_state',
      )).getRows()[0][0]), 2);
      assert.equal(Number((await db.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'requirements' AND status = 'failed'",
      )).getRows()[0][0]), 2);
    } finally {
      db.close();
    }
    const retry = await execute(options, base);
    assert.equal(retry.records, 0);
    assert.equal(metric(retry, 'requirements'), '0');
    assert.equal(metric(retry, 'skills'), '0');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('restarts after the first of multiple extraction batches', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(`
        INSERT INTO ingest_ads (id, headline, canonical_hash, text_hash,
                                first_seen_snapshot, last_seen_snapshot)
        SELECT 'extra-' || i::VARCHAR, 'Butiksäljare', 'h-' || i::VARCHAR, 't-' || i::VARCHAR,
               DATE '2026-12-15', DATE '2026-12-15'
        FROM range(500) AS t(i)
      `);
    } finally {
      db.close();
    }
    const options = { date: '2026-12-16', dryRun: false };
    const base: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(false),
    };
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase, batch) => {
        if (phase === 'batch' && batch === 0) throw new Error('after first batch');
      },
    }), /after first batch/);
    const check = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await check.connection.runAndReadAll(
        'SELECT count(*) FROM ad_requirements',
      )).getRows()[0][0]), 500);
      assert.equal(Number((await check.connection.runAndReadAll(
        'SELECT count(*) FROM requirements_skill_state',
      )).getRows()[0][0]), 500);
    } finally {
      check.close();
    }
    const resumed = await execute(options, base);
    assert.equal(resumed.records, 2);
    assert.equal(metric(resumed, 'requirements'), '2');
    assert.equal(metric(resumed, 'skills'), '2');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('restarts after pruning deleted ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const options = { date: '2026-12-16', dryRun: false };
    const base: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(false),
    };
    await execute(options, base);
    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run("DELETE FROM ingest_ads WHERE id = 'ad-java'");
    } finally {
      db.close();
    }
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'prune') throw new Error('after prune commit');
      },
    }), /after prune commit/);
    const check = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await check.connection.runAndReadAll(
        'SELECT count(*) FROM requirements_extractions',
      )).getRows()[0][0]), 1);
      assert.equal(Number((await check.connection.runAndReadAll(
        'SELECT count(*) FROM requirements_skills',
      )).getRows()[0][0]), 0);
    } finally {
      check.close();
    }
    assert.equal((await execute(options, base)).records, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('extracts requirements and skills incrementally', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    let fetches = 0;
    const deps: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => {
        fetches += 1;
        return catalog(false);
      },
    };

    const first = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(first.records, 2);
    assert.equal(first.inserted, 2);
    assert.equal(fetches, 1);
    assert.equal(metric(first, 'entry level'), '1');
    assert.equal(metric(first, 'skill rows'), '1');

    const db = await openDb({ path: env.dbPath });
    try {
      const requirements = await db.connection.runAndReadAll(`
        SELECT ad_id, entry_level, experience_required, license_required, license_codes
        FROM ad_requirements ORDER BY ad_id
      `);
      assert.deepEqual(requirements.getRowsJS(), [
        ['ad-entry', true, false, null, []],
        ['ad-java', false, true, true, ['B']],
      ]);
      const shapes = await db.connection.runAndReadAll(`
        SELECT json_type(required_items), json_type(preferred_items),
               json_type(evidence), json_type(languages)
        FROM ad_requirements WHERE ad_id = 'ad-java'
      `);
      assert.deepEqual(shapes.getRowsJS(), [['ARRAY', 'ARRAY', 'ARRAY', 'ARRAY']]);
      const skillEvidence = await db.connection.runAndReadAll(`
        SELECT json_type(evidence) FROM ad_skills
      `);
      assert.deepEqual(skillEvidence.getRowsJS(), [['OBJECT']]);
      const skills = await db.connection.runAndReadAll(`
        SELECT ad_id, skill_label, status FROM ad_skills ORDER BY ad_id
      `);
      assert.deepEqual(skills.getRows(), [
        ['ad-java', 'Java, programmeringsspråk', 'required'],
      ]);
      const states = await db.connection.runAndReadAll(`
        SELECT count(*) FROM requirements_skill_state
      `);
      assert.equal(Number(states.getRows()[0][0]), 2);
      const runs = await db.connection.runAndReadAll(`
        SELECT count(*) FROM stage_runs WHERE stage = 'requirements' AND status = 'success'
      `);
      assert.equal(Number(runs.getRows()[0][0]), 1);
    } finally {
      db.close();
    }

    const cached = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(cached.records, 0);
    assert.equal(fetches, 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('reprocesses changed text and refreshes skills on catalog change', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    let current = catalog(false);
    let fetches = 0;
    const deps: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => {
        fetches += 1;
        return current;
      },
    };

    await execute({ date: '2026-12-16', dryRun: false }, deps);

    const changeDb = await openDb({ path: env.dbPath });
    try {
      await changeDb.connection.run(`
        UPDATE ingest_ads SET text_hash = 't1-changed' WHERE id = 'ad-entry';
        UPDATE fulltext_documents SET content_hash = 'c1-changed' WHERE doc_key = 'pb:1';
      `);
    } finally {
      changeDb.close();
    }

    const changed = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(changed.records, 1);
    assert.equal(changed.updated, 1);
    assert.equal(fetches, 1);

    current = catalog(true);
    const refreshed = await execute(
      { date: '2026-12-16', dryRun: false, refreshSkills: true },
      deps,
    );
    assert.equal(refreshed.records, 2);
    assert.equal(metric(refreshed, 'requirements'), '0');
    assert.equal(metric(refreshed, 'skills'), '2');
    assert.equal(fetches, 2);

    const db = await openDb({ path: env.dbPath });
    try {
      const hashes = await db.connection.runAndReadAll(`
        SELECT DISTINCT catalog_hash FROM requirements_skill_state
      `);
      assert.deepEqual(hashes.getRows(), [[current.hash]]);
      const skills = await db.connection.runAndReadAll(`
        SELECT ad_id, skill_label, status FROM ad_skills ORDER BY ad_id
      `);
      assert.deepEqual(skills.getRows(), [
        ['ad-java', 'Java, programmeringsspråk', 'required'],
      ]);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('re-extracts skills on enrichment-only changes without rewriting requirements', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const deps: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(true),
    };
    await execute({ date: '2026-12-16', dryRun: false }, deps);

    const db = await openDb({ path: env.dbPath });
    let requirementAt: unknown;
    let sourceHash: unknown;
    try {
      const initial = await db.connection.runAndReadAll(`
        SELECT extracted_at, source_hash FROM requirements_extractions WHERE ad_id = 'ad-entry'
      `);
      [requirementAt, sourceHash] = initial.getRows()[0];
      await db.connection.run(`
        UPDATE ingest_ads
        SET text_enrichments_results = '{"enriched_result":{"enriched_candidates":{"competencies":[{"term":"Python","prediction":0.9}]}}}'::JSON
        WHERE id = 'ad-entry'
      `);
    } finally {
      db.close();
    }

    const changed = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(changed.records, 1);
    assert.equal(metric(changed, 'requirements'), '0');
    assert.equal(metric(changed, 'skills'), '1');

    const check = await openDb({ path: env.dbPath });
    try {
      const requirements = await check.connection.runAndReadAll(`
        SELECT extracted_at, source_hash FROM requirements_extractions WHERE ad_id = 'ad-entry'
      `);
      assert.deepEqual(requirements.getRows()[0], [requirementAt, sourceHash]);
      const skills = await check.connection.runAndReadAll(`
        SELECT skill_id, source FROM ad_skills WHERE ad_id = 'ad-entry'
      `);
      assert.deepEqual(skills.getRows(), [['python', 'enrichment']]);
      const state = await check.connection.runAndReadAll(`
        SELECT source_hash, enrichment_hash FROM requirements_skill_state WHERE ad_id = 'ad-entry'
      `);
      assert.equal(state.getRows()[0][0], sourceHash);
      assert.match(String(state.getRows()[0][1]), /^[a-f0-9]{32}$/);

      await check.connection.run(`
        UPDATE ingest_ads SET text_enrichments_results = NULL WHERE id = 'ad-entry'
      `);
    } finally {
      check.close();
    }

    const removed = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(metric(removed, 'requirements'), '0');
    assert.equal(metric(removed, 'skills'), '1');
    const final = await openDb({ path: env.dbPath });
    try {
      const skills = await final.connection.runAndReadAll(`
        SELECT count(*) FROM ad_skills WHERE ad_id = 'ad-entry'
      `);
      assert.equal(Number(skills.getRows()[0][0]), 0);
    } finally {
      final.close();
    }
    const cached = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(cached.records, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('respects refresh and limit', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const deps: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(false),
    };
    await execute({ date: '2026-12-16', dryRun: false }, deps);
    const refreshed = await execute(
      { date: '2026-12-16', dryRun: false, refresh: true, limit: 1 },
      deps,
    );
    assert.equal(refreshed.records, 1);
    assert.equal(metric(refreshed, 'requirements'), '1');
    assert.equal(metric(refreshed, 'skills'), '1');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('dry run reports candidates without writing', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const deps: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(false),
    };
    await execute({ date: '2026-12-16', dryRun: false }, deps);

    const changeDb = await openDb({ path: env.dbPath });
    try {
      await changeDb.connection.run(`
        UPDATE ingest_ads SET text_hash = 't1-dry' WHERE id = 'ad-entry';
        UPDATE fulltext_documents SET content_hash = 'c1-dry' WHERE doc_key = 'pb:1';
      `);
    } finally {
      changeDb.close();
    }

    const beforeRuns = await openDb({ path: env.dbPath });
    let runsBefore = 0;
    try {
      runsBefore = Number(
        (await beforeRuns.connection.runAndReadAll(
          "SELECT count(*) FROM stage_runs WHERE stage = 'requirements'",
        )).getRows()[0][0],
      );
    } finally {
      beforeRuns.close();
    }

    const dry = await execute({ date: '2026-12-16', dryRun: true }, deps);
    assert.equal(dry.records, 1);
    assert.equal(metric(dry, 'requirements'), '1');

    const afterRuns = await openDb({ path: env.dbPath });
    try {
      const runsAfter = Number(
        (await afterRuns.connection.runAndReadAll(
          "SELECT count(*) FROM stage_runs WHERE stage = 'requirements'",
        )).getRows()[0][0],
      );
      assert.equal(runsAfter, runsBefore);
    } finally {
      afterRuns.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('prunes requirements, skills and state for deleted ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const deps: RequirementsDeps = {
      dbPath: env.dbPath,
      tmpDir: env.tmpDir,
      fetchCatalog: async () => catalog(false),
    };
    await execute({ date: '2026-12-16', dryRun: false }, deps);

    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(`
        UPDATE ingest_ads SET text_hash = 't1' WHERE id = 'ad-entry';
        UPDATE fulltext_documents SET content_hash = 'c1' WHERE doc_key = 'pb:1';
        INSERT INTO requirements_extractions
        SELECT 'orphan', source_hash, extractor_version, requirements_stated,
               entry_level, entry_level_confidence, experience_required,
               experience_min_years, experience_max_years, education_level,
               education_required, license_required, license_codes, languages,
               certifications, required_items, preferred_items, evidence,
               method, confidence, flags, extracted_at
        FROM requirements_extractions LIMIT 1;
        INSERT INTO requirements_skills
        SELECT 'orphan', skill_id, status, confidence, source, evidence,
               source_hash, extractor_version, extracted_at
        FROM requirements_skills LIMIT 1;
        INSERT INTO requirements_skill_state
          (ad_id, source_hash, enrichment_hash, extractor_version, catalog_hash, extracted_at)
        SELECT 'orphan', source_hash, enrichment_hash, extractor_version, catalog_hash, extracted_at
        FROM requirements_skill_state LIMIT 1;
      `);
    } finally {
      db.close();
    }

    const report = await execute({ date: '2026-12-16', dryRun: false }, deps);
    assert.equal(report.records, 0);

    const check = await openDb({ path: env.dbPath });
    try {
      const counts = await check.connection.runAndReadAll(`
        SELECT
          (SELECT count(*) FROM requirements_extractions WHERE ad_id = 'orphan'),
          (SELECT count(*) FROM requirements_skills WHERE ad_id = 'orphan'),
          (SELECT count(*) FROM requirements_skill_state WHERE ad_id = 'orphan')
      `);
      assert.deepEqual(
        counts.getRows().map((row) => row.map((value) => Number(value))),
        [[0, 0, 0]],
      );
    } finally {
      check.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
