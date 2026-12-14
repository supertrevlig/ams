import path from 'node:path';
import { log, type Stage, type StageOptions, type StageReport } from '../../log.ts';
import { extractSnapshot } from './extract.ts';
import { fetchSnapshot } from './fetch.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const RAW_DIR = path.join(DATA_DIR, 'raw');
const TMP_DIR = path.join(DATA_DIR, 'tmp');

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

  log.warn('load step not implemented yet; snapshot is fetched and extracted only');

  return {
    snapshot: options.date,
    records: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    rejected: 0,
    adsTotal: 0,
    durationMs: Math.round(performance.now() - startedAt),
    rawPath: path.relative(process.cwd(), download.path),
    rawBytes: download.bytes,
  };
};
