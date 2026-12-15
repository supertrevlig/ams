import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import { log, type Stage, type StageOptions, type StageReport } from '../../log.ts';
import {
  adUrl,
  createApiClient,
  DEFAULT_API_BASE,
  mapWithConcurrency,
  type FetchAdResult,
} from './api.ts';
import { flushBatch, toTimestamp, type BatchRow } from './batch.ts';
import { resolveAd, toSourceLinks } from './resolve.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const STAGE = 'fulltext';
const BATCH_DOCUMENTS = 500;
const API_CONCURRENCY = 4;

const numbers = new Intl.NumberFormat('en-US');

export interface FulltextDeps {
  dbPath: string;
  tmpDir: string;
  apiBaseUrl: string;
  fetchAd: (platsbankenId: string) => Promise<FetchAdResult>;
}

interface CandidateRow {
  id: string;
  url: string;
  sourceLinks: unknown;
  canonicalHash: string;
  targetHash: string | null;
}

interface SelectedAd {
  adId: string;
  canonicalHash: string;
  targetHash: string | null;
}

interface DocumentGroup {
  docKey: string;
  platsbankenId: string;
  targetUrl: string;
  ads: SelectedAd[];
}

// Ads that already have an ok document and unchanged content are not selected.
// `removed` is terminal unless the ad's tracked content changes.
const CANDIDATES = `
  SELECT
    a.id,
    a.url,
    to_json(a.source_links) AS source_links_json,
    a.canonical_hash,
    t.source_canonical_hash AS target_hash
  FROM ads a
  LEFT JOIN fulltext_targets t ON t.ad_id = a.id
  LEFT JOIN fulltext_documents d ON d.doc_key = t.doc_key
  WHERE $refresh::BOOLEAN
     OR t.ad_id IS NULL
     OR d.doc_key IS NULL
     OR d.status NOT IN ('ok', 'removed')
     OR t.source_canonical_hash IS DISTINCT FROM a.canonical_hash
  ORDER BY
    (a.valid_through IS NOT NULL AND a.valid_through < $run_date::DATE) ASC,
    a.valid_through ASC NULLS LAST,
    md5(a.id)
`;

function timestamp(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value);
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

export async function execute(
  options: StageOptions,
  deps: FulltextDeps,
): Promise<StageReport> {
  const startedAt = new Date();
  const db = await openDb({ path: deps.dbPath });
  try {
    const reader = await db.connection.runAndReadAll(CANDIDATES, {
      refresh: options.refresh === true,
      run_date: options.date,
    });
    const candidates: CandidateRow[] = reader.getRows().map((row) => ({
      id: String(row[0]),
      url: String(row[1] ?? ''),
      sourceLinks: row[2],
      canonicalHash: String(row[3] ?? ''),
      targetHash: timestamp(row[4]),
    }));

    const groups: DocumentGroup[] = [];
    const byKey = new Map<string, DocumentGroup>();
    let external = 0;
    let unsupported = 0;

    for (const row of candidates) {
      const resolution = resolveAd({
        id: row.id,
        url: row.url,
        sourceLinks: toSourceLinks(row.sourceLinks),
      });
      if (resolution.kind === 'external') {
        external += 1;
        continue;
      }
      if (resolution.kind === 'unsupported') {
        unsupported += 1;
        continue;
      }
      let group = byKey.get(resolution.docKey);
      if (group === undefined) {
        if (options.limit !== undefined && groups.length >= options.limit) {
          continue;
        }
        group = {
          docKey: resolution.docKey,
          platsbankenId: resolution.platsbankenId,
          targetUrl: adUrl(deps.apiBaseUrl, resolution.platsbankenId),
          ads: [],
        };
        byKey.set(resolution.docKey, group);
        groups.push(group);
      }
      group.ads.push({
        adId: row.id,
        canonicalHash: row.canonicalHash,
        targetHash: row.targetHash,
      });
    }

    const existing = new Map<string, string>();
    const stored = await db.connection.runAndReadAll('SELECT doc_key, status FROM fulltext_documents');
    for (const [docKey, status] of stored.getRows()) {
      existing.set(String(docKey), String(status));
    }

    const needsFetch = (group: DocumentGroup): boolean => {
      if (options.refresh === true) {
        return true;
      }
      const status = existing.get(group.docKey);
      const terminal = status === 'ok' || status === 'removed';
      if (!terminal) {
        return true;
      }
      return group.ads.some(
        (ad) => ad.targetHash !== null && ad.targetHash !== ad.canonicalHash,
      );
    };

    const totalAds = await db.connection.runAndReadAll('SELECT count(*) FROM ads');
    const adsTotal = Number(totalAds.getRows()[0][0]);
    const apiAds = groups.reduce((sum, group) => sum + group.ads.length, 0);

    if (options.dryRun) {
      const wouldFetch = groups.filter(needsFetch).length;
      log.info('dry run: resolved candidates', {
        candidates: candidates.length,
        documents: groups.length,
        wouldFetch,
      });
      return {
        snapshot: options.date,
        records: candidates.length,
        inserted: 0,
        updated: 0,
        deleted: 0,
        rejected: 0,
        adsTotal,
        durationMs: Date.now() - startedAt.getTime(),
        metrics: [
          ['resolved', `${numbers.format(apiAds)} api   ${numbers.format(external)} crawl   ${numbers.format(unsupported)} unsupported`],
          ['to fetch', numbers.format(wouldFetch)],
        ],
      };
    }

    let inserted = 0;
    let updated = 0;
    let reused = 0;
    let fetched = 0;
    let failed = 0;
    let removed = 0;
    let textBytes = 0;

    for (let offset = 0; offset < groups.length; offset += BATCH_DOCUMENTS) {
      const chunk = groups.slice(offset, offset + BATCH_DOCUMENTS);
      const results = await mapWithConcurrency(chunk, API_CONCURRENCY, async (group) => {
        if (!needsFetch(group)) {
          return { group, result: null };
        }
        return { group, result: await deps.fetchAd(group.platsbankenId) };
      });

      const batch: BatchRow[] = [];
      const now = new Date();
      const at = toTimestamp(now);

      for (const { group, result } of results) {
        for (const ad of group.ads) {
          batch.push({
            row_type: 'target',
            ad_id: ad.adId,
            doc_key: group.docKey,
            kind: 'platsbanken',
            target_url: group.targetUrl,
            source_canonical_hash: ad.canonicalHash,
            resolved_at: at,
          });
        }
        if (result === null) {
          reused += 1;
          continue;
        }

        fetched += 1;
        if (result.status === 'ok') {
          if (existing.has(group.docKey)) {
            updated += 1;
          } else {
            inserted += 1;
          }
          textBytes += result.bytes ?? 0;
        } else if (result.status === 'removed') {
          removed += 1;
        } else {
          failed += 1;
        }

        batch.push({
          row_type: 'document',
          doc_key: group.docKey,
          kind: 'platsbanken',
          source_url: group.targetUrl,
          status: result.status,
          http_status: result.httpStatus,
          fetched_at: at,
          content_hash:
            result.text === null ? null : createHash('md5').update(result.text).digest('hex'),
          text: result.text,
          text_html: result.textHtml,
          lang: result.lang,
          headline: result.headline,
          employer_name: result.employerName,
          application_url: result.applicationUrl,
          document_json: result.documentJson,
          bytes: result.bytes,
          duration_ms: result.durationMs,
          error: result.error,
        });
        batch.push({
          row_type: 'fetch',
          doc_key: group.docKey,
          attempted_at: at,
          status: result.status,
          http_status: result.httpStatus,
          duration_ms: result.durationMs,
          error: result.error,
        });
      }

      await flushBatch(db.connection, batch, deps.tmpDir);
      for (const { group, result } of results) {
        if (result !== null) {
          existing.set(group.docKey, result.status);
        }
      }
      log.info('flushed documents', { documents: Math.min(BATCH_DOCUMENTS, groups.length - offset) });
    }

    const docs = await db.connection.runAndReadAll('SELECT count(*) FROM fulltext_documents');
    const durationMs = Date.now() - startedAt.getTime();

    await db.connection.run(
      `INSERT INTO stage_runs (
         stage, run_date, status, records_raw, inserted, updated, deleted,
         duration_ms, error, started_at, finished_at
       ) VALUES (
         $stage, $date::DATE, 'success', $records, $inserted, $updated, 0,
         $duration, NULL, $started::TIMESTAMP, $finished::TIMESTAMP
       )`,
      {
        stage: STAGE,
        date: options.date,
        records: candidates.length,
        inserted,
        updated,
        duration: durationMs,
        started: startedAt.toISOString(),
        finished: new Date().toISOString(),
      },
    );

    log.info('applied documents', {
      fetched,
      inserted,
      updated,
      reused,
      removed,
      failed,
    });

    return {
      snapshot: options.date,
      records: candidates.length,
      inserted,
      updated,
      deleted: 0,
      rejected: failed,
      adsTotal,
      durationMs,
      metrics: [
        ['resolved', `${numbers.format(apiAds)} api   ${numbers.format(external)} crawl   ${numbers.format(unsupported)} unsupported`],
        ['fetched', numbers.format(fetched)],
        ['reused', numbers.format(reused)],
        ['removed', numbers.format(removed)],
        ['failed', numbers.format(failed)],
        ['documents', numbers.format(Number(docs.getRows()[0][0]))],
        ['text', `${(textBytes / 1_000_000).toFixed(1)} MB`],
      ],
    };
  } catch (error) {
    await recordFailure(db.connection, options.date, startedAt, error);
    throw error;
  } finally {
    db.close();
  }
}

export const run: Stage = async (options: StageOptions): Promise<StageReport> => {
  const client = createApiClient();
  return execute(options, {
    dbPath: DB_PATH,
    tmpDir: TMP_DIR,
    apiBaseUrl: DEFAULT_API_BASE,
    fetchAd: (platsbankenId) => client.fetchAd(platsbankenId),
  });
};
