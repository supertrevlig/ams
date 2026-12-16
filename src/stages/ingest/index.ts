import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import { log, type Stage, type StageOptions, type StageReport } from '../../log.ts';
import { extractSnapshot } from './extract.ts';
import { fetchSnapshot } from './fetch.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const RAW_DIR = path.join(DATA_DIR, 'raw');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const STAGE = 'ingest';

export interface ApplyResult {
  records: number;
  inserted: number;
  updated: number;
  deleted: number;
  adsTotal: number;
}

export async function applySnapshot(
  connection: DuckDBConnection,
  jsonlPath: string,
  date: string,
  dryRun: boolean,
  startedAt: Date,
): Promise<ApplyResult> {
  const [loadSql, validateSql, deltaSql] = await Promise.all([
    readFile(path.join(import.meta.dirname, 'load.sql'), 'utf8'),
    readFile(path.join(import.meta.dirname, 'validate.sql'), 'utf8'),
    readFile(path.join(import.meta.dirname, 'delta.sql'), 'utf8'),
  ]);

  const result: ApplyResult = { records: 0, inserted: 0, updated: 0, deleted: 0, adsTotal: 0 };

  await connection.run('BEGIN');
  try {
    await connection.run(loadSql, { path: jsonlPath });
    const staged = await connection.runAndReadAll('SELECT count(*) FROM staging');
    result.records = Number(staged.getRows()[0][0]);
    const invalid = await connection.runAndReadAll(validateSql);
    const first = invalid.getRows()[0];
    if (first !== undefined) {
      throw new Error(`invalid snapshot record ${String(first[0] ?? '<missing id>')}: ${String(first[1])}`);
    }

    const watermarkReader = await connection.runAndReadAll(
      'SELECT coalesce(max(rowid), -1) FROM ingest_ad_events',
    );
    const watermark = Number(watermarkReader.getRows()[0][0]);

    await connection.run('SET VARIABLE snapshot_date = $date::DATE', { date });
    await connection.run(deltaSql);

    const changes = await connection.runAndReadAll(
      'SELECT event, count(*) AS n FROM ingest_ad_events WHERE rowid > $watermark GROUP BY event',
      { watermark },
    );
    for (const [event, count] of changes.getRows()) {
      const n = Number(count);
      if (event === 'inserted') {
        result.inserted = n;
      } else if (event === 'updated') {
        result.updated = n;
      } else if (event === 'deleted') {
        result.deleted = n;
      }
    }

    const total = await connection.runAndReadAll('SELECT count(*) FROM ads');
    result.adsTotal = Number(total.getRows()[0][0]);

    if (!dryRun) {
      await connection.run(
        `INSERT INTO stage_runs (
           stage, run_date, status, records_raw, inserted, updated, deleted,
           duration_ms, error, started_at, finished_at
         ) VALUES (
           $stage, $date::DATE, 'success', $records, $inserted, $updated, $deleted,
           $duration, NULL, $started::TIMESTAMP, $finished::TIMESTAMP
         )`,
        {
          stage: STAGE,
          date,
          records: result.records,
          inserted: result.inserted,
          updated: result.updated,
          deleted: result.deleted,
          duration: Date.now() - startedAt.getTime(),
          started: startedAt.toISOString(),
          finished: new Date().toISOString(),
        },
      );
    }

    log.info('applied delta', { ...result });

    if (dryRun) {
      await connection.run('ROLLBACK');
      log.warn('dry run: rolled back');
    } else {
      await connection.run('COMMIT');
    }
  } catch (error) {
    await connection.run('ROLLBACK');
    throw error;
  }

  return result;
}

async function findSuccessfulRun(
  connection: DuckDBConnection,
  date: string,
): Promise<{ records: number } | null> {
  const reader = await connection.runAndReadAll(
    `SELECT records_raw FROM stage_runs
     WHERE stage = $stage AND run_date = $date::DATE AND status = 'success'
     ORDER BY started_at DESC
     LIMIT 1`,
    { stage: STAGE, date },
  );
  const row = reader.getRows()[0];
  if (row === undefined) {
    return null;
  }
  return { records: Number(row[0] ?? 0) };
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

export const run: Stage = async (options: StageOptions): Promise<StageReport> => {
  const startedAt = new Date();
  const db = await openDb({ path: DB_PATH });
  try {
    const prior = await findSuccessfulRun(db.connection, options.date);
    if (prior !== null) {
      const total = await db.connection.runAndReadAll('SELECT count(*) FROM ads');
      log.info('snapshot already ingested, skipping', { date: options.date });
      return {
        snapshot: options.date,
        records: prior.records,
        inserted: 0,
        updated: 0,
        deleted: 0,
        rejected: 0,
        adsTotal: Number(total.getRows()[0][0]),
        durationMs: Date.now() - startedAt.getTime(),
      };
    }

    const { download, extract, applied } = await (async () => {
      try {
        const download = await fetchSnapshot(options.date, RAW_DIR);
        log.info('fetched snapshot', {
          path: download.path,
          bytes: download.bytes,
          sha256: download.sha256,
        });

        const extract = await extractSnapshot(download.path, TMP_DIR, options.date);
        log.info('extracted snapshot', { path: extract.path, bytes: extract.bytes });

        const applied = await applySnapshot(
          db.connection,
          extract.path,
          options.date,
          options.dryRun,
          startedAt,
        );
        return { download, extract, applied };
      } catch (error) {
        await recordFailure(db.connection, options.date, startedAt, error);
        throw error;
      }
    })();

    await rm(extract.path, { force: true });

    return {
      snapshot: options.date,
      records: applied.records,
      inserted: applied.inserted,
      updated: applied.updated,
      deleted: applied.deleted,
      rejected: 0,
      adsTotal: applied.adsTotal,
      durationMs: Date.now() - startedAt.getTime(),
      rawPath: path.relative(process.cwd(), download.path),
      rawBytes: download.bytes,
    };
  } finally {
    db.close();
  }
};
