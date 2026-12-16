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
import { createCrawler as buildCrawler, type FetchPageResult } from './crawl.ts';
import { createRobotsStore } from './robots.ts';
import {
  externalCandidates,
  resolveAd,
  toSourceLinks,
  urlDocKey,
} from './resolve.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const STAGE = 'fulltext';
const BATCH_DOCUMENTS = 500;
const API_CONCURRENCY = 4;
const CRAWL_CONCURRENCY = 4;

const numbers = new Intl.NumberFormat('en-US');

export interface FulltextDeps {
  dbPath: string;
  tmpDir: string;
  apiBaseUrl: string;
  fetchAd: (platsbankenId: string) => Promise<FetchAdResult>;
  createCrawler: (connection: DuckDBConnection) => (url: string) => Promise<FetchPageResult>;
}

interface CandidateRow {
  id: string;
  url: string;
  sourceLinks: unknown;
  canonicalHash: string;
  resolutionHash: string;
  headline: string | null;
  employerName: string | null;
  targetHash: string | null;
}

interface SelectedAd {
  adId: string;
  canonicalHash: string;
  resolutionHash: string;
  targetHash: string | null;
  origin: 'url' | 'source_link';
  headline: string | null;
  employerName: string | null;
  crawlCandidates: string[];
}

interface CrawlAd {
  adId: string;
  canonicalHash: string;
  resolutionHash: string;
  candidates: string[];
}

interface DocumentGroup {
  docKey: string;
  platsbankenId: string;
  targetUrl: string;
  ads: SelectedAd[];
}

interface DocMeta {
  status: string;
  headline: string | null;
  employerName: string | null;
}

const CANDIDATES = `
  SELECT
    a.id,
    a.url,
    to_json(a.source_links) AS source_links_json,
    a.canonical_hash,
    a.resolution_hash,
    a.headline,
    a.employer_name,
    t.source_resolution_hash AS target_hash
  FROM ads a
  LEFT JOIN fulltext_targets t ON t.ad_id = a.id
  LEFT JOIN fulltext_documents d ON d.doc_key = t.doc_key
  LEFT JOIN fulltext_unsupported u ON u.ad_id = a.id
    AND u.source_resolution_hash = coalesce(a.resolution_hash, '')
  WHERE $refresh::BOOLEAN
     OR (u.ad_id IS NULL AND (
       t.ad_id IS NULL
       OR d.doc_key IS NULL
       OR d.status NOT IN ('ok', 'removed')
       OR t.source_resolution_hash IS DISTINCT FROM coalesce(a.resolution_hash, '')
     ))
  ORDER BY
    (a.valid_through IS NOT NULL AND a.valid_through < $run_date::DATE) ASC,
    a.valid_through ASC NULLS LAST,
    md5(a.id)
`;

function timestamp(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function normalize(value: string | null): string {
  return (value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function overlaps(left: string, right: string): boolean {
  return left.length >= 4 && right.length >= 4 && (left.includes(right) || right.includes(left));
}

function mirrorMatches(meta: DocMeta, ad: SelectedAd): boolean {
  const docHeadline = normalize(meta.headline);
  const adHeadline = normalize(ad.headline);
  const docEmployer = normalize(meta.employerName);
  const adEmployer = normalize(ad.employerName);
  if (docHeadline === '' && docEmployer === '') {
    return true;
  }
  if (adHeadline === '' && adEmployer === '') {
    return true;
  }
  return overlaps(docHeadline, adHeadline) || overlaps(docEmployer, adEmployer);
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex');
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
      resolutionHash: String(row[4] ?? ''),
      headline: text(row[5]),
      employerName: text(row[6]),
      targetHash: timestamp(row[7]),
    }));

    const groups: DocumentGroup[] = [];
    const byKey = new Map<string, DocumentGroup>();
    const crawlQueue: CrawlAd[] = [];
    const unsupportedRows: BatchRow[] = [];
    let external = 0;
    let unsupported = 0;

    for (const row of candidates) {
      const ad = {
        id: row.id,
        url: row.url,
        sourceLinks: toSourceLinks(row.sourceLinks),
      };
      const resolution = resolveAd(ad);
      if (resolution.kind === 'unsupported') {
        unsupported += 1;
        unsupportedRows.push({
          row_type: 'unsupported',
          ad_id: row.id,
          source_resolution_hash: row.resolutionHash,
          reason: resolution.reason,
          resolved_at: toTimestamp(new Date()),
        });
        continue;
      }
      if (resolution.kind === 'external') {
        external += 1;
        crawlQueue.push({
          adId: row.id,
          canonicalHash: row.canonicalHash,
          resolutionHash: row.resolutionHash,
          candidates: resolution.candidates,
        });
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
        resolutionHash: row.resolutionHash,
        targetHash: row.targetHash,
        origin: resolution.origin,
        headline: row.headline,
        employerName: row.employerName,
        crawlCandidates: externalCandidates(ad),
      });
    }

    const existing = new Map<string, DocMeta>();
    const stored = await db.connection.runAndReadAll(
      'SELECT doc_key, status, headline, employer_name FROM fulltext_documents',
    );
    for (const [docKey, status, headline, employerName] of stored.getRows()) {
      existing.set(String(docKey), {
        status: String(status),
        headline: text(headline),
        employerName: text(employerName),
      });
    }

    const needsFetch = (group: DocumentGroup): boolean => {
      if (options.refresh === true) {
        return true;
      }
      const meta = existing.get(group.docKey);
      if (meta === undefined) {
        return true;
      }
      if (meta.status !== 'ok' && meta.status !== 'removed') {
        return true;
      }
      return group.ads.some(
        (ad) => ad.targetHash !== null && ad.targetHash !== ad.resolutionHash,
      );
    };

    const totalAds = await db.connection.runAndReadAll('SELECT count(*) FROM ads');
    const adsTotal = Number(totalAds.getRows()[0][0]);
    const apiAds = groups.reduce((sum, group) => sum + group.ads.length, 0);

    if (options.dryRun) {
      const apiToFetch = groups.filter(needsFetch).length;
      const crawlToFetch =
        options.limit === undefined
          ? crawlQueue.length
          : Math.min(options.limit, crawlQueue.length);
      log.info('dry run: resolved candidates', {
        candidates: candidates.length,
        documents: groups.length,
        apiToFetch,
        crawlToFetch,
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
          ['to fetch', `${numbers.format(apiToFetch)} api   ${numbers.format(crawlToFetch)} pages`],
        ],
      };
    }

    await flushBatch(db.connection, unsupportedRows, deps.tmpDir);
    const fetchPage = deps.createCrawler(db.connection);
    let inserted = 0;
    let updated = 0;
    let reused = 0;
    let apiFetched = 0;
    let removed = 0;
    let apiFailed = 0;
    let mirrorMisses = 0;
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
      const fallbacks: CrawlAd[] = [];

      for (const { group, result } of results) {
        const meta: DocMeta | undefined =
          result === null
            ? existing.get(group.docKey)
            : {
                status: result.status,
                headline: result.headline,
                employerName: result.employerName,
              };

        for (const ad of group.ads) {
          const keep =
            ad.origin === 'url' ||
            meta === undefined ||
            (meta.status === 'ok' &&
              (mirrorMatches(meta, ad) || ad.crawlCandidates.length === 0));
          if (keep) {
            batch.push({
              row_type: 'target',
              ad_id: ad.adId,
              doc_key: group.docKey,
              kind: 'platsbanken',
              target_url: group.targetUrl,
              source_canonical_hash: ad.canonicalHash,
              source_resolution_hash: ad.resolutionHash,
              resolved_at: at,
            });
            continue;
          }
          mirrorMisses += 1;
          fallbacks.push({
            adId: ad.adId,
            canonicalHash: ad.canonicalHash,
            resolutionHash: ad.resolutionHash,
            candidates: ad.crawlCandidates,
          });
        }

        if (result === null) {
          reused += 1;
          continue;
        }

        apiFetched += 1;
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
          apiFailed += 1;
        }

        batch.push({
          row_type: 'document',
          doc_key: group.docKey,
          kind: 'platsbanken',
          source_url: group.targetUrl,
          status: result.status,
          http_status: result.httpStatus,
          fetched_at: at,
          content_hash: result.text === null ? null : md5(result.text),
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
        existing.set(group.docKey, {
          status: result.status,
          headline: result.headline,
          employerName: result.employerName,
        });
      }

      crawlQueue.push(...fallbacks);
      await flushBatch(db.connection, batch, deps.tmpDir);
      log.info('flushed documents', {
        documents: Math.min(BATCH_DOCUMENTS, groups.length - offset),
      });
    }

    const crawlLimit =
      options.limit === undefined
        ? crawlQueue.length
        : Math.min(options.limit, crawlQueue.length);
    const crawlAds = crawlQueue.slice(0, crawlLimit);
    const pageCache = new Map<string, Promise<FetchPageResult>>();
    const fetchOnce = (url: string): Promise<FetchPageResult> => {
      const cached = pageCache.get(url);
      if (cached !== undefined) {
        return cached;
      }
      const pending = fetchPage(url);
      pageCache.set(url, pending);
      return pending;
    };

    let pagesFetched = 0;
    let blocked = 0;
    let pageFailed = 0;

    for (let offset = 0; offset < crawlAds.length; offset += BATCH_DOCUMENTS) {
      const chunk = crawlAds.slice(offset, offset + BATCH_DOCUMENTS);
      const results = await mapWithConcurrency(chunk, CRAWL_CONCURRENCY, async (ad) => {
        let last: { url: string; result: FetchPageResult } | null = null;
        for (const url of ad.candidates) {
          const result = await fetchOnce(url);
          last = { url, result };
          if (result.status === 'ok') {
            break;
          }
        }
        return { ad, last };
      });

      const batch: BatchRow[] = [];
      const at = toTimestamp(new Date());
      const documents = new Map<string, { url: string; result: FetchPageResult }>();

      for (const { ad, last } of results) {
        if (last === null) {
          continue;
        }
        const docKey = urlDocKey(last.url);
        batch.push({
          row_type: 'target',
          ad_id: ad.adId,
          doc_key: docKey,
          kind: 'external',
          target_url: last.url,
          source_canonical_hash: ad.canonicalHash,
          source_resolution_hash: ad.resolutionHash,
          resolved_at: at,
        });
        if (!documents.has(docKey)) {
          documents.set(docKey, last);
        }
      }

      for (const [docKey, { url, result }] of documents) {
        pagesFetched += 1;
        if (result.status === 'ok') {
          if (existing.has(docKey)) {
            updated += 1;
          } else {
            inserted += 1;
          }
          textBytes += result.bytes ?? 0;
        } else if (result.status === 'blocked') {
          blocked += 1;
        } else {
          pageFailed += 1;
        }

        batch.push({
          row_type: 'document',
          doc_key: docKey,
          kind: 'external',
          source_url: url,
          status: result.status,
          http_status: result.httpStatus,
          fetched_at: at,
          content_hash: result.text === null ? null : md5(result.text),
          text: result.text,
          text_html: result.textHtml,
          lang: result.lang,
          headline: result.headline,
          employer_name: result.employerName,
          application_url: result.applicationUrl,
          document_json: null,
          bytes: result.bytes,
          duration_ms: result.durationMs,
          error: result.error,
        });
        batch.push({
          row_type: 'fetch',
          doc_key: docKey,
          attempted_at: at,
          status: result.status,
          http_status: result.httpStatus,
          duration_ms: result.durationMs,
          error: result.error,
        });
        existing.set(docKey, {
          status: result.status,
          headline: result.headline,
          employerName: result.employerName,
        });
      }

      await flushBatch(db.connection, batch, deps.tmpDir);
      log.info('flushed pages', {
        documents: Math.min(BATCH_DOCUMENTS, crawlAds.length - offset),
      });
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
      api: apiFetched,
      pages: pagesFetched,
      inserted,
      updated,
      reused,
      removed,
      mirrorMisses,
      failed: apiFailed + pageFailed,
      blocked,
    });

    return {
      snapshot: options.date,
      records: candidates.length,
      inserted,
      updated,
      deleted: 0,
      rejected: apiFailed + pageFailed,
      adsTotal,
      durationMs,
      metrics: [
        ['resolved', `${numbers.format(apiAds)} api   ${numbers.format(external)} crawl   ${numbers.format(unsupported)} unsupported`],
        ['api', `${numbers.format(apiFetched)} fetched   ${numbers.format(reused)} reused`],
        ['pages', `${numbers.format(pagesFetched)} fetched   ${numbers.format(blocked)} blocked   ${numbers.format(pageFailed)} failed`],
        ['mirrors', `${numbers.format(mirrorMisses)} fell back`],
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
    createCrawler: (connection) =>
      buildCrawler({ robots: createRobotsStore(connection) }).fetchPage,
  });
};
