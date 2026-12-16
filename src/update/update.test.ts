import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../db.ts';
import type { StageOptions, StageReport } from '../log.ts';
import type { SnapshotHead } from '../stages/ingest/fetch.ts';
import { nextDate, runUpdate, type UpdateDeps } from './index.ts';

interface Env {
  dir: string;
  dbPath: string;
}

type StageName = 'ingest' | 'fulltext' | 'requirements' | 'occupations';

interface FakeCall {
  stage: StageName;
  date: string;
  dryRun: boolean;
}

async function makeEnv(): Promise<Env> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-update-'));
  return { dir, dbPath: path.join(dir, 'test.duckdb') };
}

async function seed(
  env: Env,
  options: {
    snapshot: string;
    ingestFinished: string;
    fulltextFinished: string | null;
    requirementsFinished: string | null;
    occupationsFinished: string | null;
  },
): Promise<void> {
  const db = await openDb({ path: env.dbPath });
  try {
    await db.connection.run(
      `INSERT INTO ingest_ads (id, canonical_hash, first_seen_snapshot, last_seen_snapshot)
       VALUES ('seed', 'h', $snapshot::DATE, $snapshot::DATE)`,
      { snapshot: options.snapshot },
    );
    await db.connection.run(
      `INSERT INTO stage_runs
         (stage, run_date, status, records_raw, inserted, updated, deleted,
          duration_ms, error, started_at, finished_at)
       VALUES ('ingest', $snapshot::DATE, 'success', 1, 1, 0, 0, 1, NULL,
               $at::TIMESTAMP, $at::TIMESTAMP)`,
      { snapshot: options.snapshot, at: options.ingestFinished },
    );
    for (const [stage, finished] of [
      ['fulltext', options.fulltextFinished],
      ['requirements', options.requirementsFinished],
      ['occupations', options.occupationsFinished],
    ] as const) {
      if (finished === null) {
        continue;
      }
      await db.connection.run(
        `INSERT INTO stage_runs
           (stage, run_date, status, records_raw, inserted, updated, deleted,
            duration_ms, error, started_at, finished_at)
         VALUES ($stage, $snapshot::DATE, 'success', 1, 0, 0, 0, 1, NULL,
                 $at::TIMESTAMP, $at::TIMESTAMP)`,
        { stage, snapshot: options.snapshot, at: finished },
      );
    }
  } finally {
    db.close();
  }
}

async function recordRun(env: Env, stage: StageName, date: string): Promise<void> {
  const db = await openDb({ path: env.dbPath });
  try {
    const at = new Date().toISOString();
    await db.connection.run(
      `INSERT INTO stage_runs
         (stage, run_date, status, records_raw, inserted, updated, deleted,
          duration_ms, error, started_at, finished_at)
       VALUES ($stage, $date::DATE, 'success', 1, 1, 0, 0, 1, NULL,
               $at::TIMESTAMP, $at::TIMESTAMP)`,
      { stage, date, at },
    );
    if (stage === 'ingest') {
      await db.connection.run(
        `INSERT INTO ingest_ads (id, canonical_hash, first_seen_snapshot, last_seen_snapshot)
         SELECT 'update-fake', 'h', $date::DATE, $date::DATE
         WHERE NOT EXISTS (SELECT 1 FROM ingest_ads)`,
        { date },
      );
      await db.connection.run(
        `UPDATE ingest_ads SET last_seen_snapshot = $date::DATE`,
        { date },
      );
    }
  } finally {
    db.close();
  }
}

function fakeDeps(
  env: Env,
  availability: Record<string, number>,
  fail: StageName | null = null,
): { deps: UpdateDeps; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const stage = (name: StageName) => async (options: StageOptions): Promise<StageReport> => {
    calls.push({ stage: name, date: options.date, dryRun: options.dryRun });
    if (fail === name) {
      throw new Error(`${name} boom`);
    }
    if (!options.dryRun) {
      await recordRun(env, name, options.date);
    }
    return {
      snapshot: options.date,
      records: 1,
      inserted: 1,
      updated: 0,
      deleted: 0,
      rejected: 0,
      adsTotal: 1,
      durationMs: 1,
    };
  };
  return {
    calls,
    deps: {
      dbPath: env.dbPath,
      headSnapshot: async (date: string): Promise<SnapshotHead> => ({
        status: availability[date] ?? 404,
        contentLength: availability[date] === 200 ? 100 : null,
      }),
      runIngest: stage('ingest'),
      runFulltext: stage('fulltext'),
      runRequirements: stage('requirements'),
      runOccupations: stage('occupations'),
    },
  };
}

interface Capture {
  out: string[];
  err: string[];
  restore: () => void;
}

function capture(): Capture {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  };
  return {
    out,
    err,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

async function run(
  env: Env,
  argv: string[],
  availability: Record<string, number>,
  fail: StageName | null = null,
): Promise<{ code: number; out: string; err: string; calls: FakeCall[] }> {
  const { deps, calls } = fakeDeps(env, availability, fail);
  const output = capture();
  try {
    const code = await runUpdate(argv, deps);
    return {
      code,
      out: output.out.join('\n'),
      err: output.err.join('\n'),
      calls,
    };
  } finally {
    output.restore();
  }
}

void test('advances one calendar day', () => {
  assert.equal(nextDate('2026-12-15'), '2026-12-16');
  assert.equal(nextDate('2026-12-31'), '2027-01-01');
  assert.equal(nextDate('2028-02-28'), '2028-02-29');
  assert.equal(nextDate('2027-02-28'), '2027-03-01');
});

void test('tells a fresh database how to bootstrap', async () => {
  const env = await makeEnv();
  try {
    const result = await run(env, [], {});
    assert.equal(result.code, 1);
    assert.match(result.out, /no snapshot ingested yet/);
    assert.match(result.out, /update --date YYYY-MM-DD/);
    assert.equal(result.calls.length, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('reports no new snapshot without running a stage', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, [], {});
    assert.equal(result.code, 0);
    assert.match(result.out, /2026-12-16 is not available yet/);
    assert.equal(result.calls.length, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('ingests, enriches and reports the next check', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, [], { '2026-12-16': 200, '2026-12-17': 200 });
    assert.equal(result.code, 0);
    assert.deepEqual(
      result.calls.map((call) => `${call.stage}:${call.date}`),
      [
        'ingest:2026-12-16',
        'fulltext:2026-12-16',
        'requirements:2026-12-16',
        'occupations:2026-12-16',
      ],
    );
    assert.match(result.out, /2026-12-17 is available/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('says up to date when the following date is missing', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, [], { '2026-12-16': 200 });
    assert.equal(result.code, 0);
    assert.match(result.out, /up to date through 2026-12-16/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('repairs stale enrichment before checking the next snapshot', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T00:20:00Z',
      requirementsFinished: '2026-12-16T00:22:00Z',
      occupationsFinished: '2026-12-16T00:25:00Z',
    });
    const result = await run(env, [], {});
    assert.equal(result.code, 0);
    assert.deepEqual(
      result.calls.map((call) => `${call.stage}:${call.date}`),
      [
        'fulltext:2026-12-15',
        'requirements:2026-12-15',
        'occupations:2026-12-15',
      ],
    );
    assert.match(result.out, /2026-12-16 is not available yet/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('stops at a failed stage', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, [], { '2026-12-16': 200 }, 'fulltext');
    assert.equal(result.code, 1);
    assert.deepEqual(
      result.calls.map((call) => `${call.stage}:${call.date}`),
      ['ingest:2026-12-16', 'fulltext:2026-12-16'],
    );
    assert.match(result.err, /fulltext boom/);
    assert.match(result.out, /fulltext failed: fulltext boom/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('bootstraps a fresh database with --date', async () => {
  const env = await makeEnv();
  try {
    const result = await run(env, ['--date', '2026-12-15'], { '2026-12-15': 200 });
    assert.equal(result.code, 0);
    assert.deepEqual(
      result.calls.map((call) => `${call.stage}:${call.date}`),
      [
        'ingest:2026-12-15',
        'fulltext:2026-12-15',
        'requirements:2026-12-15',
        'occupations:2026-12-15',
      ],
    );
    assert.match(result.out, /up to date through 2026-12-15/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('rejects --date when a snapshot already exists', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, ['--date', '2026-12-16'], {});
    assert.equal(result.code, 2);
    assert.match(result.out, /database already has snapshot 2026-12-15/);
    assert.equal(result.calls.length, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('dry run reports without running stages', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, ['--dry-run'], {});
    assert.equal(result.code, 0);
    assert.match(result.out, /from\s+2026-12-15/);
    assert.match(result.out, /available\s+no/);
    assert.equal(result.calls.length, 0);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('emits machine-readable JSON', async () => {
  const env = await makeEnv();
  try {
    await seed(env, {
      snapshot: '2026-12-15',
      ingestFinished: '2026-12-16T00:32:00Z',
      fulltextFinished: '2026-12-16T01:00:00Z',
      requirementsFinished: '2026-12-16T01:30:00Z',
      occupationsFinished: '2026-12-16T02:00:00Z',
    });
    const result = await run(env, ['--json'], { '2026-12-16': 200 });
    assert.equal(result.code, 0);
    const payload = JSON.parse(result.out) as Record<string, unknown>;
    assert.equal(payload.result, 'ingested');
    assert.equal(payload.from, '2026-12-15');
    assert.equal(payload.to, '2026-12-16');
    assert.equal(payload.available, true);
    assert.equal(payload.next_available, false);
    const stages = payload.stages as Array<Record<string, unknown>>;
    assert.deepEqual(
      stages.map((stage) => stage.stage),
      ['ingest', 'fulltext', 'requirements', 'occupations'],
    );
    const status = payload.status as Record<string, unknown>;
    const ingest = status.ingest as Record<string, unknown>;
    assert.equal(ingest.snapshot, '2026-12-16');
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
