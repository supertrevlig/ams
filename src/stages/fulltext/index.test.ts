import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import type { StageReport } from '../../log.ts';
import type { FetchAdResult } from './api.ts';
import { execute, type FulltextDeps } from './index.ts';

interface Env {
  dir: string;
  dbPath: string;
  tmpDir: string;
}

async function makeEnv(): Promise<Env> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-fulltext-'));
  return { dir, dbPath: path.join(dir, 'test.duckdb'), tmpDir: path.join(dir, 'tmp') };
}

async function seed(dbPath: string): Promise<void> {
  const db = await openDb({ path: dbPath });
  try {
    await db.connection.run(`
      INSERT INTO ingest_ads
        (id, url, source_links, canonical_hash, first_seen_snapshot, last_seen_snapshot, valid_through)
      VALUES
        ('ad-direct', 'https://arbetsformedlingen.se/platsbanken/annonser/111', NULL, 'h1',
         DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-mirror', 'https://thehub.io/jobs/x',
         [{'displayName': 'thehub.io', 'link': 'https://thehub.io/jobs/x'},
          {'displayName': 'arbetsformedlingen.se',
           'link': 'https://arbetsformedlingen.se/platsbanken/annonser/111'}],
         'h2', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-external', 'https://www.studentjob.se/lediga-jobb/abc', NULL, 'h3',
         DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31')
    `);
  } finally {
    db.close();
  }
}

function fakeFetch(): { fetchAd: FulltextDeps['fetchAd']; calls: () => number } {
  let calls = 0;
  async function fetchAd(platsbankenId: string): Promise<FetchAdResult> {
    calls += 1;
    const text = `Full text for ${platsbankenId}`;
    return {
      platsbankenId,
      status: 'ok',
      httpStatus: 200,
      text,
      textHtml: `<p>${text}</p>`,
      lang: null,
      headline: 'Headline',
      employerName: 'Employer',
      applicationUrl: 'https://example.com/apply',
      documentJson: { id: platsbankenId, description: { text } },
      bytes: 100,
      durationMs: 1,
      error: null,
    };
  }
  return { fetchAd, calls: () => calls };
}

function deps(env: Env, fetchAd: FulltextDeps['fetchAd']): FulltextDeps {
  return { dbPath: env.dbPath, tmpDir: env.tmpDir, apiBaseUrl: 'http://api.test', fetchAd };
}

function metric(report: StageReport, label: string): string | undefined {
  return report.metrics?.find(([name]) => name === label)?.[1];
}

test('fetches documents and dedupes a mirrored ad', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const fake = fakeFetch();

    const report = await execute(
      { date: '2026-12-15', dryRun: false },
      deps(env, fake.fetchAd),
    );
    assert.equal(report.records, 3);
    assert.equal(report.inserted, 1);
    assert.equal(report.updated, 0);
    assert.equal(report.rejected, 0);
    assert.equal(fake.calls(), 1);
    assert.equal(metric(report, 'documents'), '1');

    const db = await openDb({ path: env.dbPath });
    try {
      const targets = await db.connection.runAndReadAll(
        'SELECT ad_id, doc_key, kind FROM fulltext_targets ORDER BY ad_id',
      );
      assert.deepEqual(targets.getRows(), [
        ['ad-direct', 'pb:111', 'platsbanken'],
        ['ad-mirror', 'pb:111', 'platsbanken'],
      ]);

      const documents = await db.connection.runAndReadAll(
        'SELECT doc_key, status, text FROM fulltext_documents',
      );
      assert.deepEqual(documents.getRows(), [['pb:111', 'ok', 'Full text for 111']]);

      const view = await db.connection.runAndReadAll(
        'SELECT ad_id, status, text FROM ad_documents ORDER BY ad_id',
      );
      assert.deepEqual(view.getRows(), [
        ['ad-direct', 'ok', 'Full text for 111'],
        ['ad-external', null, null],
        ['ad-mirror', 'ok', 'Full text for 111'],
      ]);

      const runs = await db.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'fulltext' AND status = 'success'",
      );
      assert.equal(Number(runs.getRows()[0][0]), 1);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('reuses cached documents and refetches when the hash changes', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const fake = fakeFetch();

    await execute({ date: '2026-12-15', dryRun: false }, deps(env, fake.fetchAd));
    assert.equal(fake.calls(), 1);

    const cached = await execute(
      { date: '2026-12-15', dryRun: false },
      deps(env, fake.fetchAd),
    );
    assert.equal(fake.calls(), 1);
    assert.equal(cached.records, 1);
    assert.equal(cached.inserted, 0);
    assert.equal(cached.updated, 0);

    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(
        "UPDATE ingest_ads SET canonical_hash = 'h1-changed' WHERE id = 'ad-direct'",
      );
    } finally {
      db.close();
    }

    const refreshed = await execute(
      { date: '2026-12-15', dryRun: false },
      deps(env, fake.fetchAd),
    );
    assert.equal(fake.calls(), 2);
    assert.equal(refreshed.inserted, 0);
    assert.equal(refreshed.updated, 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('respects limit and writes nothing on a dry run', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const fake = fakeFetch();

    const limited = await execute(
      { date: '2026-12-15', dryRun: false, refresh: true, limit: 1 },
      deps(env, fake.fetchAd),
    );
    assert.equal(fake.calls(), 1);
    assert.equal(limited.inserted, 1);

    const dry = await execute(
      { date: '2026-12-15', dryRun: true, refresh: true },
      deps(env, fake.fetchAd),
    );
    assert.equal(fake.calls(), 1);
    assert.equal(dry.inserted, 0);
    assert.equal(dry.updated, 0);
    assert.equal(metric(dry, 'to fetch'), '1');

    const db = await openDb({ path: env.dbPath });
    try {
      const runs = await db.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'fulltext'",
      );
      assert.equal(Number(runs.getRows()[0][0]), 1);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
