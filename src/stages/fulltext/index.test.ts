import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import type { StageReport } from '../../log.ts';
import { createApiClient } from './api.ts';
import type { FetchAdResult } from './api.ts';
import type { FetchPageResult } from './crawl.ts';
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

async function seed(
  dbPath: string,
  mirrorHeadline = 'Headline',
  mirrorEmployer = 'Employer',
): Promise<void> {
  const db = await openDb({ path: dbPath });
  try {
    await db.connection.run(
      `
      INSERT INTO ingest_ads
        (id, url, source_links, canonical_hash, text_hash, resolution_hash,
         headline, employer_name, first_seen_snapshot, last_seen_snapshot,
         valid_through)
      VALUES
        ('ad-direct', 'https://arbetsformedlingen.se/platsbanken/annonser/111', NULL,
         'h1', 't1', 'r1',
         'Direct', 'Direct AB', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-mirror', 'https://thehub.io/jobs/x',
         [{'displayName': 'thehub.io', 'link': 'https://thehub.io/jobs/x'},
          {'displayName': 'arbetsformedlingen.se',
           'link': 'https://arbetsformedlingen.se/platsbanken/annonser/111'}],
         'h2', 't2', 'r2', $mirrorHeadline, $mirrorEmployer, DATE '2026-12-14',
         DATE '2026-12-14', DATE '2026-12-31'),
        ('ad-external', 'https://www.studentjob.se/lediga-jobb/abc', NULL,
         'h3', 't3', 'r3',
         'External', 'External AB', DATE '2026-12-14', DATE '2026-12-14', DATE '2026-12-31')
    `,
      { mirrorHeadline, mirrorEmployer },
    );
  } finally {
    db.close();
  }
}

interface FakeApi {
  fetchAd: FulltextDeps['fetchAd'];
  calls: () => number;
}

function fakeApi(): FakeApi {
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

interface FakeApiRemoved extends FakeApi {
  setRemoved: (removed: boolean) => void;
}

function fakeApiRemoved(): FakeApiRemoved {
  let calls = 0;
  let removed = false;
  async function fetchAd(platsbankenId: string): Promise<FetchAdResult> {
    calls += 1;
    return {
      platsbankenId,
      status: removed ? 'removed' : 'ok',
      httpStatus: 200,
      text: removed ? null : `Full text for ${platsbankenId}`,
      textHtml: null,
      lang: null,
      headline: 'Headline',
      employerName: 'Employer',
      applicationUrl: null,
      documentJson: null,
      bytes: removed ? null : 100,
      durationMs: 1,
      error: null,
    };
  }
  return {
    fetchAd,
    calls: () => calls,
    setRemoved: (value) => {
      removed = value;
    },
  };
}

interface FakePages {
  fetchPage: (url: string) => Promise<FetchPageResult>;
  calls: () => number;
  urls: () => string[];
}

function fakePages(): FakePages {
  let calls = 0;
  const urls: string[] = [];
  async function fetchPage(url: string): Promise<FetchPageResult> {
    calls += 1;
    urls.push(url);
    return {
      status: 'ok',
      httpStatus: 200,
      text: `Full page text for ${url}`,
      textHtml: null,
      lang: 'sv',
      headline: 'Page headline',
      employerName: 'Page employer',
      applicationUrl: null,
      bytes: 500,
      durationMs: 1,
      error: null,
    };
  }
  return { fetchPage, calls: () => calls, urls: () => urls };
}

function deps(env: Env, api: FakeApi, pages: FakePages): FulltextDeps {
  return {
    dbPath: env.dbPath,
    tmpDir: env.tmpDir,
    apiBaseUrl: 'http://api.test',
    fetchAd: api.fetchAd,
    createCrawler: () => pages.fetchPage,
  };
}

function metric(report: StageReport, label: string): string | undefined {
  return report.metrics?.find(([name]) => name === label)?.[1];
}

test('restarts after committed API and crawl boundaries without refetching the API', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const api = fakeApi();
    const pages = fakePages();
    const options = { date: '2026-12-15', dryRun: false };
    const base = deps(env, api, pages);
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'api_batch') throw new Error('after API commit');
      },
    }), /after API commit/);
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 0);

    const db = await openDb({ path: env.dbPath });
    try {
      assert.equal(Number((await db.connection.runAndReadAll(
        "SELECT count(*) FROM fulltext_targets WHERE kind = 'platsbanken'",
      )).getRows()[0][0]), 2);
      assert.equal(Number((await db.connection.runAndReadAll(
        "SELECT count(*) FROM stage_runs WHERE stage = 'fulltext' AND status = 'failed'",
      )).getRows()[0][0]), 1);
    } finally {
      db.close();
    }

    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'crawl_batch') throw new Error('after crawl commit');
      },
    }), /after crawl commit/);
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
    const resumed = await execute(options, base);
    assert.equal(resumed.records, 0);
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('restarts after persisting unsupported resolutions', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(`
        INSERT INTO ingest_ads
          (id, url, canonical_hash, resolution_hash, first_seen_snapshot, last_seen_snapshot)
        VALUES ('no-link', 'javascript:void(0)', 'h4', 'r4',
                DATE '2026-12-14', DATE '2026-12-14')
      `);
    } finally {
      db.close();
    }
    const api = fakeApi();
    const pages = fakePages();
    const options = { date: '2026-12-15', dryRun: false };
    const base = deps(env, api, pages);
    await assert.rejects(execute(options, {
      ...base,
      afterPhase: async (phase) => {
        if (phase === 'unsupported') throw new Error('after unsupported commit');
      },
    }), /after unsupported commit/);
    const check = await openDb({ path: env.dbPath });
    try {
      assert.deepEqual((await check.connection.runAndReadAll(
        "SELECT status FROM ad_documents WHERE ad_id = 'no-link'",
      )).getRows(), [['unsupported']]);
    } finally {
      check.close();
    }
    assert.equal((await execute(options, base)).records, 3);
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('fetches documents and dedupes a mirrored ad', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const api = fakeApi();
    const pages = fakePages();

    const report = await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(report.records, 3);
    assert.equal(report.inserted, 2);
    assert.equal(report.updated, 0);
    assert.equal(report.rejected, 0);
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
    assert.equal(metric(report, 'documents'), '2');

    const db = await openDb({ path: env.dbPath });
    try {
      const targets = await db.connection.runAndReadAll(
        'SELECT ad_id, kind FROM fulltext_targets ORDER BY ad_id',
      );
      assert.deepEqual(targets.getRows(), [
        ['ad-direct', 'platsbanken'],
        ['ad-external', 'external'],
        ['ad-mirror', 'platsbanken'],
      ]);

      const view = await db.connection.runAndReadAll(
        'SELECT ad_id, status, text IS NOT NULL FROM ad_documents ORDER BY ad_id',
      );
      assert.deepEqual(view.getRows(), [
        ['ad-direct', 'ok', true],
        ['ad-external', 'ok', true],
        ['ad-mirror', 'ok', true],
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
    const api = fakeApi();
    const pages = fakePages();

    await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);

    const cached = await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
    assert.equal(cached.records, 0);
    assert.equal(cached.inserted, 0);
    assert.equal(cached.updated, 0);

    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(
        "UPDATE ingest_ads SET resolution_hash = 'r1-changed' WHERE id = 'ad-direct'",
      );
    } finally {
      db.close();
    }

    const refreshed = await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(api.calls(), 2);
    assert.equal(pages.calls(), 1);
    assert.equal(refreshed.inserted, 0);
    assert.equal(refreshed.updated, 1);

    const db2 = await openDb({ path: env.dbPath });
    try {
      await db2.connection.run(
        "UPDATE ingest_ads SET canonical_hash = 'h1-metadata-only' WHERE id = 'ad-direct'",
      );
    } finally {
      db2.close();
    }

    const unchanged = await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(api.calls(), 2);
    assert.equal(unchanged.records, 0);
    assert.equal(unchanged.updated, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('falls back to crawling when a mirror headline does not match', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath, 'Completely different role', 'Another Company');
    const api = fakeApi();
    const pages = fakePages();

    const report = await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 2);
    assert.equal(metric(report, 'mirrors'), '1 fell back');

    const db = await openDb({ path: env.dbPath });
    try {
      const targets = await db.connection.runAndReadAll(
        'SELECT ad_id, kind FROM fulltext_targets ORDER BY ad_id',
      );
      assert.deepEqual(targets.getRows(), [
        ['ad-direct', 'platsbanken'],
        ['ad-external', 'external'],
        ['ad-mirror', 'external'],
      ]);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('falls back to crawling when the mirror is removed', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const api = fakeApiRemoved();
    api.setRemoved(true);
    const pages = fakePages();

    const report = await execute({ date: '2026-12-15', dryRun: false }, deps(env, api, pages));
    assert.equal(pages.calls(), 2);
    assert.equal(report.rejected, 0);
    assert.equal(metric(report, 'mirrors'), '1 fell back');

    const db = await openDb({ path: env.dbPath });
    try {
      const targets = await db.connection.runAndReadAll(
        'SELECT ad_id, kind FROM fulltext_targets ORDER BY ad_id',
      );
      assert.deepEqual(targets.getRows(), [
        ['ad-direct', 'platsbanken'],
        ['ad-external', 'external'],
        ['ad-mirror', 'external'],
      ]);
    } finally {
      db.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('respects limit and writes nothing on a dry run', async () => {
  const env = await makeEnv();
  try {
    await seed(env.dbPath);
    const api = fakeApi();
    const pages = fakePages();

    const limited = await execute(
      { date: '2026-12-15', dryRun: false, refresh: true, limit: 1 },
      deps(env, api, pages),
    );
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
    assert.equal(limited.inserted, 2);

    const dry = await execute(
      { date: '2026-12-15', dryRun: true, refresh: true },
      deps(env, api, pages),
    );
    assert.equal(api.calls(), 1);
    assert.equal(pages.calls(), 1);
    assert.equal(dry.inserted, 0);
    assert.equal(dry.updated, 0);
    assert.equal(metric(dry, 'to fetch'), '1 api   1 pages');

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

test('persists unsupported resolutions until the input changes', async () => {
  const env = await makeEnv();
  try {
    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(`
        INSERT INTO ingest_ads
          (id, url, canonical_hash, resolution_hash, first_seen_snapshot, last_seen_snapshot)
        VALUES
          ('ad-js', 'https://saljpoolen.se/job/1', 'h1', 'r1',
           DATE '2026-12-14', DATE '2026-12-14'),
          ('ad-no-url', 'mailto:example@example.com', 'h2', 'r2',
           DATE '2026-12-14', DATE '2026-12-14')
      `);
    } finally {
      db.close();
    }
    const api = fakeApi();
    const pages = fakePages();
    const options = { date: '2026-12-15', dryRun: false };

    const first = await execute(options, deps(env, api, pages));
    assert.equal(first.records, 2);
    assert.equal(api.calls(), 0);
    assert.equal(pages.calls(), 0);
    const check = await openDb({ path: env.dbPath });
    try {
      const rows = await check.connection.runAndReadAll(`
        SELECT ad_id, kind, status, error FROM ad_documents ORDER BY ad_id
      `);
      assert.deepEqual(rows.getRows(), [
        ['ad-js', 'none', 'unsupported', 'js_only'],
        ['ad-no-url', 'none', 'unsupported', 'no_http_url'],
      ]);
      await check.connection.run(`
        UPDATE ingest_ads
        SET url = 'https://studentjob.se/jobs/1', resolution_hash = 'r1-changed'
        WHERE id = 'ad-js'
      `);
    } finally {
      check.close();
    }

    const changed = await execute(options, deps(env, api, pages));
    assert.equal(changed.records, 1);
    assert.equal(pages.calls(), 1);
    const restored = await openDb({ path: env.dbPath });
    try {
      const view = await restored.connection.runAndReadAll(`
        SELECT ad_id, kind, status FROM ad_documents ORDER BY ad_id
      `);
      assert.deepEqual(view.getRows(), [
        ['ad-js', 'external', 'ok'],
        ['ad-no-url', 'none', 'unsupported'],
      ]);
      const state = await restored.connection.runAndReadAll(`
        SELECT ad_id FROM fulltext_unsupported ORDER BY ad_id
      `);
      assert.deepEqual(state.getRows(), [['ad-no-url']]);
    } finally {
      restored.close();
    }

    const cached = await execute(options, deps(env, api, pages));
    assert.equal(cached.records, 0);
    assert.equal(pages.calls(), 1);

    const changedBackDb = await openDb({ path: env.dbPath });
    try {
      await changedBackDb.connection.run(`
        UPDATE ingest_ads
        SET url = 'https://saljpoolen.se/job/1', resolution_hash = 'r1-again'
        WHERE id = 'ad-js'
      `);
    } finally {
      changedBackDb.close();
    }
    const unsupportedAgain = await execute(options, deps(env, api, pages));
    assert.equal(unsupportedAgain.records, 1);
    const final = await openDb({ path: env.dbPath });
    try {
      const view = await final.connection.runAndReadAll(`
        SELECT kind, status FROM ad_documents WHERE ad_id = 'ad-js'
      `);
      assert.deepEqual(view.getRows(), [['none', 'unsupported']]);
      const targets = await final.connection.runAndReadAll(`
        SELECT count(*) FROM fulltext_targets WHERE ad_id = 'ad-js'
      `);
      assert.equal(Number(targets.getRows()[0][0]), 0);
    } finally {
      final.close();
    }
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

test('does not repeat an API 404 until resolution changes or refresh is requested', async () => {
  const env = await makeEnv();
  try {
    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(`
        INSERT INTO ingest_ads
          (id, url, canonical_hash, resolution_hash, first_seen_snapshot, last_seen_snapshot)
        VALUES ('ad-missing', 'https://arbetsformedlingen.se/platsbanken/annonser/404',
                'h1', 'r1', DATE '2026-12-14', DATE '2026-12-14')
      `);
    } finally {
      db.close();
    }

    let requests = 0;
    const api = createApiClient({
      attempts: 1,
      fetchImpl: (async () => {
        requests++;
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });
    const pages = fakePages();
    const runDeps: FulltextDeps = {
      ...deps(env, fakeApi(), pages),
      fetchAd: api.fetchAd,
    };
    const options = { date: '2026-12-15', dryRun: false };
    const first = await execute(options, runDeps);
    assert.equal(first.records, 1);
    assert.equal(first.rejected, 0);
    assert.equal(requests, 1);
    assert.equal(pages.calls(), 0);

    const check = await openDb({ path: env.dbPath });
    try {
      const row = await check.connection.runAndReadAll(`
        SELECT status, http_status, error FROM ad_documents WHERE ad_id = 'ad-missing'
      `);
      assert.deepEqual(row.getRows(), [['removed', 404, 'HTTP 404']]);
      const attempts = await check.connection.runAndReadAll(`
        SELECT status, http_status FROM fulltext_fetches
      `);
      assert.deepEqual(attempts.getRows(), [['removed', 404]]);
    } finally {
      check.close();
    }

    const cached = await execute(options, runDeps);
    assert.equal(cached.records, 0);
    assert.equal(requests, 1);

    const changedDb = await openDb({ path: env.dbPath });
    try {
      await changedDb.connection.run(`
        UPDATE ingest_ads SET resolution_hash = 'r2' WHERE id = 'ad-missing'
      `);
    } finally {
      changedDb.close();
    }
    const changed = await execute(options, runDeps);
    assert.equal(changed.records, 1);
    assert.equal(requests, 2);

    await execute({ ...options, refresh: true }, runDeps);
    assert.equal(requests, 3);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
