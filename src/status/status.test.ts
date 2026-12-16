import assert from 'node:assert/strict';
import test from 'node:test';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../db.ts';
import {
  collectStatus,
  formatAge,
  formatDuration,
  renderJson,
  renderText,
} from './index.ts';

async function withConnection<T>(fn: (connection: DuckDBConnection) => Promise<T>): Promise<T> {
  const db = await openDb({ path: ':memory:' });
  try {
    return await fn(db.connection);
  } finally {
    db.close();
  }
}

async function seed(connection: DuckDBConnection): Promise<void> {
  await connection.run(`
    INSERT INTO ingest_ads (id, canonical_hash, first_seen_snapshot, last_seen_snapshot)
    VALUES
      ('a', 'h1', DATE '2026-12-15', DATE '2026-12-15'),
      ('b', 'h2', DATE '2026-12-15', DATE '2026-12-15'),
      ('c', 'h3', DATE '2026-12-15', DATE '2026-12-15'),
      ('d', 'h4', DATE '2026-12-15', DATE '2026-12-15');

    INSERT INTO fulltext_targets
      (ad_id, doc_key, kind, target_url, source_canonical_hash,
       source_resolution_hash, resolved_at)
    VALUES
      ('a', 'pb:1', 'platsbanken', 'https://example.test/1', 'h1', 'r1',
       TIMESTAMP '2026-12-16 00:40:00'),
      ('b', 'pb:2', 'platsbanken', 'https://example.test/2', 'h2', 'r2',
       TIMESTAMP '2026-12-16 00:40:00'),
      ('c', 'pb:3', 'platsbanken', 'https://example.test/3', 'h3', 'r3',
       TIMESTAMP '2026-12-16 00:40:00');

    INSERT INTO fulltext_documents
      (doc_key, kind, source_url, status, fetched_at, text)
    VALUES
      ('pb:1', 'platsbanken', 'https://example.test/1', 'ok',
       TIMESTAMP '2026-12-16 00:41:00', 'Text'),
      ('pb:2', 'platsbanken', 'https://example.test/2', 'removed',
       TIMESTAMP '2026-12-16 00:41:00', NULL),
      ('pb:3', 'platsbanken', 'https://example.test/3', 'http_error',
       TIMESTAMP '2026-12-16 00:41:00', NULL);

    INSERT INTO occupations_concepts (concept_id, preferred_label, deprecated)
    VALUES ('c1', 'Utvecklare', false);

    INSERT INTO occupations_assignments
      (ad_id, source_concept_id, concept_id, method, confidence, flags,
       source_hash, assigned_at)
    VALUES ('a', 'c1', 'c1', 'source', 1.0, [], 'r1',
            TIMESTAMP '2026-12-16 01:00:00');

    INSERT INTO occupations_embeddings
      (ad_id, model, text_hash, vector, created_at, source_hash)
    VALUES
      ('a', 'test-model', 't1', [1.0, 0.0], TIMESTAMP '2026-12-16 01:00:00', 'r1'),
      ('b', 'test-model', 't2', [0.0, 1.0], TIMESTAMP '2026-12-16 01:00:00', 'r2');

    INSERT INTO requirements_extractions
      (ad_id, source_hash, extractor_version, requirements_stated,
       entry_level, entry_level_confidence, method, flags, extracted_at)
    VALUES
      ('a', 'r1', 'requirements-5', true, true, 0.9, 'rule', [],
       TIMESTAMP '2026-12-16 01:30:00'),
      ('b', 'r2', 'requirements-5', true, false, 0, 'rule', [],
       TIMESTAMP '2026-12-16 01:30:00');

    INSERT INTO requirements_skill_concepts
      (concept_id, preferred_label, deprecated)
    VALUES ('java', 'Java, programmeringsspråk', false);

    INSERT INTO requirements_skills
      (ad_id, skill_id, status, confidence, source, evidence, source_hash,
       extractor_version, extracted_at)
    VALUES ('a', 'java', 'required', 0.95, 'lexicon', '{"text":"Java"}'::JSON,
            'r1', 'skills-4', TIMESTAMP '2026-12-16 01:30:00');

    INSERT INTO stage_runs
      (stage, run_date, status, records_raw, inserted, updated, deleted,
       duration_ms, error, started_at, finished_at)
    VALUES
      ('ingest', DATE '2026-12-15', 'success', 4, 4, 10, 1, 1000, NULL,
       TIMESTAMP '2026-12-16 00:31:00', TIMESTAMP '2026-12-16 00:32:00'),
      ('fulltext', DATE '2026-12-16', 'success', 4, 0, 0, 0, 2000, NULL,
       TIMESTAMP '2026-12-16 00:59:00', TIMESTAMP '2026-12-16 01:00:00'),
      ('requirements', DATE '2026-12-16', 'success', 2, 0, 0, 0, 1500, NULL,
       TIMESTAMP '2026-12-16 01:29:00', TIMESTAMP '2026-12-16 01:30:00'),
      ('occupations', DATE '2026-12-16', 'success', 4, 0, 0, 0, 3000, NULL,
       TIMESTAMP '2026-12-16 01:59:00', TIMESTAMP '2026-12-16 02:00:00'),
      ('ingest', DATE '2026-12-16', 'failed', NULL, NULL, NULL, NULL, 500,
       'not published yet', TIMESTAMP '2026-12-16 17:30:00',
       TIMESTAMP '2026-12-16 17:30:00');
  `);
}

void test('formats update durations', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(60_000), '1m');
  assert.equal(formatDuration(90_000), '1m 30s');
  assert.equal(formatDuration(11 * 60_000 + 29_000), '11m 29s');
  assert.equal(formatDuration(60 * 60_000), '1h');
  assert.equal(formatDuration((60 + 39) * 60_000), '1h 39m');
});

void test('formats ages', () => {
  assert.equal(formatAge(0), 'just now');
  assert.equal(formatAge(59_000), 'just now');
  assert.equal(formatAge(5 * 60_000), '5m ago');
  assert.equal(formatAge(8 * 60 * 60_000), '8h ago');
  assert.equal(formatAge(26 * 60 * 60_000), '1d 2h ago');
  assert.equal(formatAge(48 * 60 * 60_000), '2d ago');
  assert.equal(formatAge(-1), 'just now');
});

void test('collects the last ingest and database state', async () => {
  await withConnection(async (connection) => {
    await seed(connection);
    const report = await collectStatus(
      connection,
      new Date('2026-12-16T08:00:00Z'),
      '/tmp/test.duckdb',
    );

    assert.equal(report.database, '/tmp/test.duckdb');
    assert.equal(report.ingest?.snapshot, '2026-12-15');
    assert.equal(report.ingest?.finishedAt, '2026-12-16T00:32:00Z');
    assert.equal(report.ingest?.ageMs, 7 * 60 * 60_000 + 28 * 60_000);
    assert.equal(report.ingest?.inserted, 4);
    assert.equal(report.ingest?.deleted, 1);
    assert.equal(report.lastAttempt?.error, 'not published yet');
    assert.equal(report.lastAttempt?.startedAt, '2026-12-16T17:30:00Z');
    assert.equal(report.ads.total, 4);
    assert.equal(report.ads.lastSeenSnapshot, '2026-12-15');
    assert.deepEqual(report.documents, {
      ok: 1,
      removed: 1,
      failed: 1,
      missing: 1,
    });
    assert.equal(report.occupations.assigned, 1);
    assert.equal(report.occupations.unresolved, 3);
    assert.equal(report.occupations.vectors, 2);
    assert.equal(report.fulltext.finishedAt, '2026-12-16T01:00:00Z');
    assert.equal(report.requirements.extracted, 2);
    assert.equal(report.requirements.entryLevel, 1);
    assert.equal(report.requirements.skillAds, 1);
    assert.equal(report.requirements.finishedAt, '2026-12-16T01:30:00Z');
    assert.equal(report.occupations.finishedAt, '2026-12-16T02:00:00Z');
    assert.equal(report.update?.durationMs, (60 + 29) * 60_000);
    assert.equal(report.update?.startedAt, '2026-12-16T00:31:00Z');
    assert.equal(report.update?.finishedAt, '2026-12-16T02:00:00Z');

    const text = renderText(report);
    assert.match(text, /database\s+\/tmp\/test\.duckdb/);
    assert.match(text, /snapshot\s+2026-12-15/);
    assert.match(text, /update\s+1h 29m/);
    assert.match(text, /\+4 inserted · 1 deleted/);
    assert.match(text, /requirements\s+2 extracted \(50\.0%\) · 1 entry level · 1 with skills/);
    assert.match(text, /occupations\s+1 assigned \(25\.0%\)/);
    assert.match(text, /last try\s+2026-12-16 17:30 UTC\s+failed: not published yet/);

    const json = JSON.parse(renderJson(report)) as Record<string, unknown>;
    assert.equal(json.database, '/tmp/test.duckdb');
    assert.equal(json.now, '2026-12-16T08:00:00.000Z');
    const ingest = json.ingest as Record<string, unknown>;
    assert.equal(ingest.finished_at, '2026-12-16T00:32:00Z');
    assert.equal(ingest.age_ms, 7 * 60 * 60_000 + 28 * 60_000);
    const update = json.update as Record<string, unknown>;
    assert.equal(update.duration_ms, (60 + 29) * 60_000);
    assert.equal(update.started_at, '2026-12-16T00:31:00Z');
    const ads = json.ads as Record<string, unknown>;
    assert.equal(ads.last_seen_snapshot, '2026-12-15');
    const requirements = json.requirements as Record<string, unknown>;
    assert.equal(requirements.extracted, 2);
    assert.equal(requirements.entry_level, 1);
    assert.equal(requirements.skill_ads, 1);
    const occupations = json.occupations as Record<string, unknown>;
    assert.equal(occupations.vectors, 2);
  });
});

void test('reports an empty database', async () => {
  await withConnection(async (connection) => {
    const report = await collectStatus(connection, new Date('2026-12-16T08:00:00Z'));
    assert.equal(report.ingest, null);
    assert.equal(report.ads.total, 0);
    assert.equal(report.documents.missing, 0);
    const text = renderText(report);
    assert.match(text, /snapshot\s+none/);
    assert.match(text, /run\s+ams ingest/);
  });
});

void test('reports pending enrichment instead of an update duration', async () => {
  await withConnection(async (connection) => {
    await connection.run(`
      INSERT INTO stage_runs
        (stage, run_date, status, records_raw, inserted, updated, deleted,
         duration_ms, error, started_at, finished_at)
      VALUES ('ingest', DATE '2026-12-15', 'success', 0, 0, 0, 0, 1000, NULL,
              TIMESTAMP '2026-12-16 00:31:00', TIMESTAMP '2026-12-16 00:32:00')
    `);
    const report = await collectStatus(connection, new Date('2026-12-16T08:00:00Z'));
    assert.equal(report.update, null);
    assert.match(renderText(report), /update\s+pending/);
    const json = JSON.parse(renderJson(report)) as Record<string, unknown>;
    assert.equal(json.update, null);
  });
});
