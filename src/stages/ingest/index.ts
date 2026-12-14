import { readFile } from 'node:fs/promises';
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
): Promise<ApplyResult> {
  const [loadSql, deltaSql] = await Promise.all([
    readFile(path.join(import.meta.dirname, 'load.sql'), 'utf8'),
    readFile(path.join(import.meta.dirname, 'delta.sql'), 'utf8'),
  ]);

  const result: ApplyResult = { records: 0, inserted: 0, updated: 0, deleted: 0, adsTotal: 0 };

  await connection.run('BEGIN');
  try {
    await connection.run(loadSql, { path: jsonlPath });
    const staged = await connection.runAndReadAll('SELECT count(*) FROM staging');
    result.records = Number(staged.getRows()[0][0]);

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

export const run: Stage = async (options: StageOptions): Promise<StageReport> => {
  const startedAt = performance.now();

  const download = await fetchSnapshot(options.date, RAW_DIR);
  log.info('fetched snapshot', {
    path: download.path,
    bytes: download.bytes,
    sha256: download.sha256,
  });

  const extract = await extractSnapshot(download.path, TMP_DIR, options.date);
  log.info('extracted snapshot', { path: extract.path, bytes: extract.bytes });

  const db = await openDb({ path: DB_PATH });
  let applied: ApplyResult;
  try {
    applied = await applySnapshot(db.connection, extract.path, options.date, options.dryRun);
  } finally {
    db.close();
  }

  return {
    snapshot: options.date,
    records: applied.records,
    inserted: applied.inserted,
    updated: applied.updated,
    deleted: applied.deleted,
    rejected: 0,
    adsTotal: applied.adsTotal,
    durationMs: Math.round(performance.now() - startedAt),
    rawPath: path.relative(process.cwd(), download.path),
    rawBytes: download.bytes,
  };
};
