import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import type { StageReport } from '../../log.ts';
import { normalizeLabel } from './normalize.ts';
import { storeTaxonomy, type TaxonomySnapshot } from './taxonomy.ts';
import { execute, type OccupationsDeps } from './index.ts';

interface Env {
  dir: string;
  dbPath: string;
  tmpDir: string;
}

async function makeEnv(): Promise<Env> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-occupations-'));
  return { dir, dbPath: path.join(dir, 'test.duckdb'), tmpDir: path.join(dir, 'tmp') };
}

function snapshot(): TaxonomySnapshot {
  return {
    concepts: [
      {
        concept_id: 'A',
        preferred_label: 'Systemutvecklare',
        definition: null,
        deprecated: false,
        replaced_by: null,
        ssyk_lvl4: '2512',
        ssyk_label: 'Mjukvaru- och systemutvecklare m.fl.',
        isco_lvl4: '2511',
        isco_label: 'Systemutvecklare och analytiker',
        occupation_field: 'Data/IT',
        occupation_field_id: 'F1',
      },
      {
        concept_id: 'B',
        preferred_label: 'Butiksmedarbetare',
        definition: null,
        deprecated: false,
        replaced_by: null,
        ssyk_lvl4: '5221',
        ssyk_label: 'Butikspersonal',
        isco_lvl4: '5221',
        isco_label: 'Butikspersonal',
        occupation_field: 'Försäljning',
        occupation_field_id: 'F2',
      },
      {
        concept_id: 'H',
        preferred_label: 'Kock',
        definition: null,
        deprecated: false,
        replaced_by: null,
        ssyk_lvl4: '5120',
        ssyk_label: 'Kockar',
        isco_lvl4: '5120',
        isco_label: 'Kockar',
        occupation_field: 'Hotell och restaurang',
        occupation_field_id: 'F3',
      },
      {
        concept_id: 'D',
        preferred_label: 'Systemutvecklare/Programmerare',
        definition: null,
        deprecated: true,
        replaced_by: 'A',
        ssyk_lvl4: '2512',
        ssyk_label: 'Mjukvaru- och systemutvecklare m.fl.',
        isco_lvl4: '2511',
        isco_label: 'Systemutvecklare och analytiker',
        occupation_field: 'Data/IT',
        occupation_field_id: 'F1',
      },
    ],
    terms: [
      {
        concept_id: 'A',
        term: 'Systemutvecklare',
        kind: 'preferred',
        normalized: normalizeLabel('Systemutvecklare'),
      },
      {
        concept_id: 'A',
        term: 'Utvecklare',
        kind: 'alternative',
        normalized: normalizeLabel('Utvecklare'),
      },
      {
        concept_id: 'B',
        term: 'Butiksmedarbetare',
        kind: 'preferred',
        normalized: normalizeLabel('Butiksmedarbetare'),
      },
      {
        concept_id: 'H',
        term: 'Kock',
        kind: 'preferred',
        normalized: normalizeLabel('Kock'),
      },
    ],
    relations: [],
    pages: 1,
    fetchedAt: new Date().toISOString(),
    source: 'test',
  };
}

async function seed(env: Env): Promise<void> {
  const db = await openDb({ path: env.dbPath });
  try {
    await storeTaxonomy(db.connection, snapshot(), env.tmpDir);
    await db.connection.run(`
      INSERT INTO ingest_ads
        (id, url, canonical_hash, text_hash, occupation, headline,
         first_seen_snapshot, last_seen_snapshot, valid_through)
      VALUES
        ('ad-source', 'https://example.com/1', 'h1', 't1',
         '{"name":"Systemutvecklare","occupationalCategory":{"codeValue":"A"}}'::JSON,
         'Systemutvecklare', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-deprecated', 'https://example.com/2', 'h2', 't2',
         '{"name":"Systemutvecklare/Programmerare","occupationalCategory":{"codeValue":"D"}}'::JSON,
         'Systemutvecklare', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-name', 'https://example.com/3', 'h3', 't3',
         '{"name":"Butiksmedarbetare"}'::JSON,
         'Butiksmedarbetare', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-headline', 'https://example.com/4', 'h4', 't4', NULL,
         'Senior Systemutvecklare sökes', DATE '2026-12-14', DATE '2026-12-14',
         DATE '2026-12-31'),
        ('ad-text', 'https://example.com/5', 'h5', 't5', NULL,
         'Vi söker personal', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-unresolved', 'https://example.com/6', 'h6', 't6', NULL,
         'Okänt yrke', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31')
    `);
    await db.connection.run(`
      INSERT INTO fulltext_targets
        (ad_id, doc_key, kind, target_url, source_canonical_hash, resolved_at)
      VALUES ('ad-text', 'url:x', 'external', 'https://example.com/x', 'h5',
              TIMESTAMP '2026-12-15 00:00:00')
    `);
    await db.connection.run(`
      INSERT INTO fulltext_documents
        (doc_key, kind, source_url, status, fetched_at, content_hash, text)
      VALUES ('url:x', 'external', 'https://example.com/x', 'ok',
              TIMESTAMP '2026-12-15 00:00:00', 'c5', 'Kock')
    `);
  } finally {
    db.close();
  }
}

interface FakeEmbedder {
  embedTexts: (texts: readonly string[]) => Promise<number[][]>;
  calls: () => number;
}

function fakeEmbedder(): FakeEmbedder {
  let calls = 0;
  async function embedTexts(texts: readonly string[]): Promise<number[][]> {
    calls += texts.length;
    return texts.map((text, index) => {
      const vector = new Array<number>(1024).fill(0);
      vector[index % 1024] = 1;
      vector[text.length % 1024] = 0.5;
      return vector;
    });
  }
  return { embedTexts, calls: () => calls };
}

function deps(
  env: Env,
  fetchTaxonomy: () => Promise<TaxonomySnapshot>,
  embedder: FakeEmbedder,
  validate = false,
): OccupationsDeps {
  return {
    dbPath: env.dbPath,
    tmpDir: env.tmpDir,
    fetchTaxonomy,
    embedTexts: embedder.embedTexts,
    model: 'test-model',
    validate,
  };
}

function alignedEmbedder(): FakeEmbedder {
  let calls = 0;
  async function embedTexts(texts: readonly string[]): Promise<number[][]> {
    calls += texts.length;
    return texts.map((text) => {
      const vector = new Array<number>(1024).fill(0);
      if (text.includes('Systemutvecklare')) {
        vector[0] = 1;
      } else if (text.includes('Butiksmedarbetare')) {
        vector[1] = 1;
      } else if (text.includes('Kock')) {
        vector[2] = 1;
      } else {
        vector[3] = 1;
      }
      return vector;
    });
  }
  return { embedTexts, calls: () => calls };
}

function plainFlags(value: unknown): string[] {
  const items = (value as { items?: unknown[] }).items;
  return Array.isArray(items) ? items.map(String) : [];
}

function metric(report: StageReport, label: string): string | undefined {
  return report.metrics?.find(([name]) => name === label)?.[1];
}

test('restarts after assignments and ad vectors commit without re-embedding ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const options = { date: '2026-12-15', dryRun: false };
    const embedder = fakeEmbedder();
    const base = deps(env, async () => snapshot(), embedder);
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'assignments') throw new Error('after assignments commit');
      },
    }), /after assignments commit/);
    const db = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await db.connection.runAndReadAll(
        'SELECT count(*) FROM ad_occupations WHERE method IS NOT NULL',
      )).getRows()[0][0]), 6);
      assert.equal(Number((await db.connection.runAndReadAll(
        'SELECT count(*) FROM ad_embeddings',
      )).getRows()[0][0]), 0);
    } finally {
      db.close();
    }

    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'ad_vectors') throw new Error('after ad vectors commit');
      },
    }), /after ad vectors commit/);
    const calls = embedder.calls();
    assert.equal(calls, 9);
    const retry = await execute(options, base);
    assert.equal(retry.records, 0);
    assert.equal(metric(retry, 'embedded'), '0');
    assert.equal(embedder.calls(), calls);
    const check = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await check.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'occupations' AND status = 'failed'",
      )).getRows()[0][0]), 2);
      assert.equal(Number((await check.connection.runAndReadAll(
        'SELECT count(*) FROM ad_embeddings',
      )).getRows()[0][0]), 6);
    } finally {
      check.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('restarts across taxonomy, validation and prune boundaries', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const options = { date: '2026-12-15', dryRun: false };
    const embedder = alignedEmbedder();
    const base = deps(env, async () => snapshot(), embedder, true);
    await assert.rejects(execute({ ...options, refreshTaxonomy: true }, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'taxonomy') throw new Error('after taxonomy commit');
      },
    }), /after taxonomy commit/);
    assert.equal(embedder.calls(), 0);

    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'validation') throw new Error('after validation commit');
      },
    }), /after validation commit/);
    assert.equal(embedder.calls(), 9);
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'prune') throw new Error('after prune commit');
      },
    }), /after prune commit/);
    const report = await execute(options, base);
    assert.equal(report.records, 0);
    assert.equal(embedder.calls(), 9);
    const db = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await db.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'occupations' AND status = 'failed'",
      )).getRows()[0][0]), 3);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('assigns source, remapped, label and unresolved ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    let fetches = 0;
    const embedder = fakeEmbedder();
    const report = await execute(
      { date: '2026-12-15', dryRun: false },
      deps(env, async () => {
        fetches += 1;
        return snapshot();
      }, embedder),
    );
    assert.equal(fetches, 0);
    assert.equal(embedder.calls(), 9);
    assert.equal(report.records, 6);
    assert.equal(report.inserted, 6);
    assert.equal(report.updated, 0);
    assert.equal(metric(report, 'source'), '1');
    assert.equal(metric(report, 'remapped'), '1');
    assert.equal(metric(report, 'label'), '3');
    assert.equal(metric(report, 'unresolved'), '1');
    assert.equal(metric(report, 'review'), '4');
    assert.equal(metric(report, 'embedded'), '6');
    assert.equal(metric(report, 'vectors'), '6');
    assert.equal(metric(report, 'concepts'), '3');

    const db = await openDb({ path: env.dbPath });
    try {
      const assignments = await db.connection.runAndReadAll(`
        SELECT ad_id, concept_id, method, flags
        FROM occupations_assignments ORDER BY ad_id
      `);
      const assignmentRows = assignments.getRows().map(([adId, conceptId, method, flags]) => {
        const items = (flags as { items?: unknown[] }).items;
        return [adId, conceptId, method, Array.isArray(items) ? items : []];
      });
      assert.deepEqual(assignmentRows, [
        ['ad-deprecated', 'A', 'source_remapped', ['deprecated_remapped']],
        ['ad-headline', 'A', 'label', ['label_unverified']],
        ['ad-name', 'B', 'label', ['label_unverified']],
        ['ad-source', 'A', 'source', []],
        ['ad-text', 'H', 'label', ['label_unverified']],
        ['ad-unresolved', null, 'unresolved', ['unresolved', 'no_source_concept']],
      ]);

      const view = await db.connection.runAndReadAll(`
        SELECT ad_id, occupation_name, ssyk_lvl4, occupation_field, method
        FROM ad_occupations ORDER BY ad_id
      `);
      assert.deepEqual(view.getRows(), [
        ['ad-deprecated', 'Systemutvecklare', '2512', 'Data/IT', 'source_remapped'],
        ['ad-headline', 'Systemutvecklare', '2512', 'Data/IT', 'label'],
        ['ad-name', 'Butiksmedarbetare', '5221', 'Försäljning', 'label'],
        ['ad-source', 'Systemutvecklare', '2512', 'Data/IT', 'source'],
        ['ad-text', 'Kock', '5120', 'Hotell och restaurang', 'label'],
        ['ad-unresolved', null, null, null, 'unresolved'],
      ]);

      const runs = await db.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'occupations' AND status = 'success'",
      );
      assert.equal(Number(runs.getRows()[0][0]), 1);

      const vectors = await db.connection.runAndReadAll(`
        SELECT (SELECT count(*) FROM occupations_embeddings),
               (SELECT count(*) FROM occupations_concept_embeddings),
               (SELECT len(vector) FROM occupations_embeddings LIMIT 1),
               (SELECT list_cosine_similarity(vector, vector)
                FROM occupations_embeddings LIMIT 1)
      `);
      const [adVectors, conceptVectors, dimensions, cosine] = vectors
        .getRows()[0]
        .map((value) => Number(value));
      assert.equal(adVectors, 6);
      assert.equal(conceptVectors, 3);
      assert.equal(dimensions, 1024);
      assert.ok(cosine > 0.999);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('reuses assignments and reprocesses changed ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const options = { date: '2026-12-15', dryRun: false };
    const embedder = fakeEmbedder();
    await execute(options, deps(env, async () => snapshot(), embedder));
    assert.equal(embedder.calls(), 9);

    const cached = await execute(options, deps(env, async () => snapshot(), embedder));
    assert.equal(embedder.calls(), 9);
    assert.equal(cached.records, 0);
    assert.equal(cached.inserted, 0);
    assert.equal(cached.updated, 0);

    const metadataDb = await openDb({ path: env.dbPath });
    try {
      await metadataDb.connection.run(
        "UPDATE ingest_ads SET canonical_hash = 'h1-metadata-only' WHERE id = 'ad-source'",
      );
    } finally {
      metadataDb.close();
    }

    const metadataOnly = await execute(options, deps(env, async () => snapshot(), embedder));
    assert.equal(metadataOnly.records, 0);
    assert.equal(embedder.calls(), 9);

    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(
        "UPDATE ingest_ads SET text_hash = 't1-changed', headline = 'Senior Systemutvecklare' WHERE id = 'ad-source'",
      );
    } finally {
      db.close();
    }

    const changed = await execute(options, deps(env, async () => snapshot(), embedder));
    assert.equal(embedder.calls(), 10);
    assert.equal(changed.records, 1);
    assert.equal(changed.inserted, 0);
    assert.equal(changed.updated, 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('respects limit and writes nothing on a dry run', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const embedder = fakeEmbedder();
    const dry = await execute(
      { date: '2026-12-15', dryRun: true },
      deps(env, async () => snapshot(), embedder),
    );
    assert.equal(embedder.calls(), 0);
    assert.equal(dry.records, 6);
    assert.equal(dry.inserted, 0);
    assert.equal(metric(dry, 'unresolved'), '1');

    const db = await openDb({ path: env.dbPath });
    try {
      const before = await db.connection.runAndReadAll(
        'SELECT count(*) FROM occupations_assignments',
      );
      assert.equal(Number(before.getRows()[0][0]), 0);
    } finally {
      db.close();
    }

    const limited = await execute(
      { date: '2026-12-15', dryRun: false, limit: 2 },
      deps(env, async () => snapshot(), embedder),
    );
    assert.equal(limited.records, 2);
    assert.equal(limited.inserted, 2);
    assert.equal(embedder.calls(), 5);
    assert.equal(metric(limited, 'vectors'), '2');

    const db2 = await openDb({ path: env.dbPath });
    try {
      const count = await db2.connection.runAndReadAll(
        'SELECT count(*) FROM occupations_assignments',
      );
      assert.equal(Number(count.getRows()[0][0]), 2);
      const runs = await db2.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'occupations'",
      );
      assert.equal(Number(runs.getRows()[0][0]), 1);
    } finally {
      db2.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('refreshes the taxonomy and rewrites every assignment', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const embedder = fakeEmbedder();
    await execute(
      { date: '2026-12-15', dryRun: false },
      deps(env, async () => snapshot(), embedder),
    );
    assert.equal(embedder.calls(), 9);

    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(
        "UPDATE occupations_meta SET value = '2000-01-01T00:00:00.000Z' WHERE key = 'taxonomy_fetched_at'",
      );
    } finally {
      db.close();
    }

    let fetches = 0;
    const refreshed = await execute(
      { date: '2026-12-15', dryRun: false, refreshTaxonomy: true },
      deps(env, async () => {
        fetches += 1;
        return { ...snapshot(), fetchedAt: '2026-12-16T00:00:00.000Z' };
      }, embedder),
    );
    assert.equal(fetches, 1);
    assert.equal(embedder.calls(), 12);
    assert.equal(refreshed.records, 6);
    assert.equal(refreshed.inserted, 0);
    assert.equal(refreshed.updated, 6);

    const db2 = await openDb({ path: env.dbPath });
    try {
      const meta = await db2.connection.runAndReadAll(
        "SELECT value FROM occupations_meta WHERE key = 'taxonomy_fetched_at'",
      );
      assert.deepEqual(meta.getRows(), [['2026-12-16T00:00:00.000Z']]);
    } finally {
      db2.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('keeps published concept vectors when a refresh fails after staging a batch', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const options = { date: '2026-12-15', dryRun: false };
    await execute(options, deps(env, async () => snapshot(), fakeEmbedder()));

    const db = await openDb({ path: env.dbPath });
    let previous: unknown[][];
    let previousMeta: unknown[][];
    try {
      previous = (await db.connection.runAndReadAll(`
        SELECT concept_id, model, len(vector), list_extract(vector, 1), created_at
        FROM occupation_concept_embeddings ORDER BY concept_id
      `)).getRowsJS();
      previousMeta = (await db.connection.runAndReadAll(`
        SELECT key, value FROM occupations_meta
        WHERE key IN ('embedding_model', 'concept_embeddings_taxonomy') ORDER BY key
      `)).getRowsJS();
      await db.connection.run(`
        INSERT INTO occupations_concepts (concept_id, preferred_label, deprecated)
        SELECT 'extra-' || i::VARCHAR, 'Role ' || i::VARCHAR, false
        FROM range(498) AS t(i)
      `);
    } finally {
      db.close();
    }

    let batches = 0;
    const working = fakeEmbedder();
    const failing: OccupationsDeps = {
      ...deps(env, async () => snapshot(), working),
      embedTexts: async (texts) => {
        batches++;
        if (batches === 2) {
          throw new Error('injected second concept batch failure');
        }
        return working.embedTexts(texts);
      },
    };
    await assert.rejects(
      execute({ ...options, refreshEmbeddings: true }, failing),
      /injected second concept batch failure/,
    );
    assert.equal(batches, 2);

    const check = await openDb({ path: env.dbPath });
    try {
      const published = await check.connection.runAndReadAll(`
        SELECT concept_id, model, len(vector), list_extract(vector, 1), created_at
        FROM occupation_concept_embeddings ORDER BY concept_id
      `);
      assert.deepEqual(published.getRowsJS(), previous);
      const meta = await check.connection.runAndReadAll(`
        SELECT key, value FROM occupations_meta
        WHERE key IN ('embedding_model', 'concept_embeddings_taxonomy') ORDER BY key
      `);
      assert.deepEqual(meta.getRowsJS(), previousMeta);
      const failed = await check.connection.runAndReadAll(`
        SELECT count(*) FROM stage_runs WHERE stage = 'occupations' AND status = 'failed'
      `);
      assert.equal(Number(failed.getRows()[0][0]), 1);
    } finally {
      check.close();
    }

    const retry = await execute(options, deps(env, async () => snapshot(), fakeEmbedder()));
    assert.equal(metric(retry, 'concepts'), '501');
    const final = await openDb({ path: env.dbPath });
    try {
      const count = await final.connection.runAndReadAll(
        'SELECT count(*) FROM occupation_concept_embeddings',
      );
      assert.equal(Number(count.getRows()[0][0]), 501);
    } finally {
      final.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('validates labels, flags provisional conflicts and keeps unresolved ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const seedDb = await openDb({ path: env.dbPath });
    try {
      await seedDb.connection.run(`
        UPDATE ingest_ads
        SET text_enrichments_results =
          '{"enriched_result":{"enriched_candidates":{"occupations":[
             {"concept_label":"Systemutvecklare","prediction":0.9}]}}}'::JSON
        WHERE id = 'ad-name'
      `);
    } finally {
      seedDb.close();
    }

    const report = await execute(
      { date: '2026-12-15', dryRun: false },
      deps(env, async () => snapshot(), alignedEmbedder(), true),
    );
    assert.equal(metric(report, 'validated'), '3');
    assert.equal(metric(report, 'conflicts'), '1');
    assert.equal(metric(report, 'review'), '2');

    const db = await openDb({ path: env.dbPath });
    try {
      const rows = await db.connection.runAndReadAll(`
        SELECT ad_id, concept_id, method, flags
        FROM occupations_assignments ORDER BY ad_id
      `);
      assert.deepEqual(
        rows.getRows().map(([adId, conceptId, method, flags]) => [
          adId,
          conceptId,
          method,
          plainFlags(flags),
        ]),
        [
          ['ad-deprecated', 'A', 'source_remapped', ['deprecated_remapped']],
          ['ad-headline', 'A', 'label', []],
          ['ad-name', 'B', 'label', ['enrichment_conflict']],
          ['ad-source', 'A', 'source', []],
          ['ad-text', 'H', 'label', []],
          ['ad-unresolved', null, 'unresolved', ['unresolved', 'no_source_concept']],
        ],
      );
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('prunes assignments and vectors for deleted ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const embedder = fakeEmbedder();
    const options = { date: '2026-12-15', dryRun: false };
    await execute(options, deps(env, async () => snapshot(), embedder));

    const seedDb = await openDb({ path: env.dbPath });
    try {
      await seedDb.connection.run(`
        INSERT INTO occupations_embeddings
          (ad_id, model, source_hash, text_hash, vector, created_at)
        SELECT 'orphan', model, source_hash, text_hash, vector, created_at
        FROM occupations_embeddings LIMIT 1
      `);
      await seedDb.connection.run(`
        INSERT INTO occupations_assignments
          (ad_id, source_concept_id, concept_id, method, confidence, flags,
           source_hash, assigned_at)
        SELECT 'orphan', source_concept_id, concept_id, method, confidence,
               flags, source_hash, assigned_at
        FROM occupations_assignments LIMIT 1
      `);
    } finally {
      seedDb.close();
    }

    await execute(options, deps(env, async () => snapshot(), embedder));

    const db = await openDb({ path: env.dbPath });
    try {
      const assignments = await db.connection.runAndReadAll(
        "SELECT count(*) FROM occupations_assignments WHERE ad_id = 'orphan'",
      );
      assert.equal(Number(assignments.getRows()[0][0]), 0);
      const vectors = await db.connection.runAndReadAll(
        "SELECT count(*) FROM occupations_embeddings WHERE ad_id = 'orphan'",
      );
      assert.equal(Number(vectors.getRows()[0][0]), 0);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
