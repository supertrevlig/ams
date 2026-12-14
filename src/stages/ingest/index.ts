import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../../db.ts';
import { log, type Stage, type StageOptions, type StageReport } from '../../log.ts';
import { extractSnapshot } from './extract.ts';
import { fetchSnapshot } from './fetch.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const RAW_DIR = path.join(DATA_DIR, 'raw');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');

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

  const loadSql = await readFile(path.join(import.meta.dirname, 'load.sql'), 'utf8');
  const db = await openDb({ path: DB_PATH });
  let records = 0;
  let adsTotal = 0;
  try {
    await db.connection.run('BEGIN');
    try {
      await db.connection.run(loadSql, { path: extract.path });
      const staged = await db.connection.runAndReadAll('SELECT count(*) FROM staging');
      records = Number(staged.getRows()[0][0]);
      log.info('staged snapshot', { records });
    } finally {
      await db.connection.run('ROLLBACK');
    }

    const total = await db.connection.runAndReadAll('SELECT count(*) FROM ads');
    adsTotal = Number(total.getRows()[0][0]);
  } finally {
    db.close();
  }

  log.warn('delta and upsert not implemented yet; staging was rolled back');

  return {
    snapshot: options.date,
    records,
    inserted: 0,
    updated: 0,
    deleted: 0,
    rejected: 0,
    adsTotal,
    durationMs: Math.round(performance.now() - startedAt),
    rawPath: path.relative(process.cwd(), download.path),
    rawBytes: download.bytes,
  };
};
