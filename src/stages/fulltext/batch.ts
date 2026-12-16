import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';

export type DocumentKind = 'platsbanken' | 'external';

export interface TargetBatchRow {
  row_type: 'target';
  ad_id: string;
  doc_key: string;
  kind: DocumentKind;
  target_url: string;
  source_canonical_hash: string;
  source_resolution_hash: string;
  resolved_at: string;
}

export interface DocumentBatchRow {
  row_type: 'document';
  doc_key: string;
  kind: DocumentKind;
  source_url: string;
  status: string;
  http_status: number | null;
  fetched_at: string;
  content_hash: string | null;
  text: string | null;
  text_html: string | null;
  lang: string | null;
  headline: string | null;
  employer_name: string | null;
  application_url: string | null;
  document_json: unknown;
  bytes: number | null;
  duration_ms: number;
  error: string | null;
}

export interface FetchBatchRow {
  row_type: 'fetch';
  doc_key: string;
  attempted_at: string;
  status: string;
  http_status: number | null;
  duration_ms: number;
  error: string | null;
}

export interface UnsupportedBatchRow {
  row_type: 'unsupported';
  ad_id: string;
  source_resolution_hash: string;
  reason: string;
  resolved_at: string;
}

export type BatchRow = TargetBatchRow | DocumentBatchRow | FetchBatchRow | UnsupportedBatchRow;

/** Timestamp literal DuckDB casts to TIMESTAMP in UTC. */
export function toTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

const COLUMNS = `{
  row_type: 'VARCHAR',
  ad_id: 'VARCHAR',
  doc_key: 'VARCHAR',
  kind: 'VARCHAR',
  target_url: 'VARCHAR',
  source_canonical_hash: 'VARCHAR',
  source_resolution_hash: 'VARCHAR',
  reason: 'VARCHAR',
  resolved_at: 'TIMESTAMP',
  source_url: 'VARCHAR',
  status: 'VARCHAR',
  http_status: 'INTEGER',
  fetched_at: 'TIMESTAMP',
  content_hash: 'VARCHAR',
  text: 'VARCHAR',
  text_html: 'VARCHAR',
  lang: 'VARCHAR',
  headline: 'VARCHAR',
  employer_name: 'VARCHAR',
  application_url: 'VARCHAR',
  document_json: 'JSON',
  bytes: 'BIGINT',
  duration_ms: 'BIGINT',
  error: 'VARCHAR',
  attempted_at: 'TIMESTAMP'
}`;

const LOAD = `CREATE OR REPLACE TEMP TABLE fulltext_batch AS
  SELECT * FROM read_json($path, format = 'newline_delimited', columns = ${COLUMNS})`;

const DELETE_TARGETS = `DELETE FROM fulltext_targets
  WHERE ad_id IN (SELECT ad_id FROM fulltext_batch WHERE row_type IN ('target', 'unsupported'))`;

const DELETE_UNSUPPORTED = `DELETE FROM fulltext_unsupported
  WHERE ad_id IN (SELECT ad_id FROM fulltext_batch WHERE row_type IN ('target', 'unsupported'))`;

const INSERT_UNSUPPORTED = `INSERT INTO fulltext_unsupported
  (ad_id, source_resolution_hash, reason, resolved_at)
  SELECT ad_id, source_resolution_hash, reason, resolved_at
  FROM fulltext_batch WHERE row_type = 'unsupported' AND ad_id IS NOT NULL`;

const INSERT_TARGETS = `INSERT INTO fulltext_targets
  (ad_id, doc_key, kind, target_url, source_canonical_hash, source_resolution_hash,
   resolved_at)
  SELECT ad_id, doc_key, kind, target_url, source_canonical_hash,
         source_resolution_hash, resolved_at
  FROM fulltext_batch WHERE row_type = 'target' AND ad_id IS NOT NULL`;

const DELETE_DOCUMENTS = `DELETE FROM fulltext_documents
  WHERE doc_key IN (SELECT doc_key FROM fulltext_batch WHERE row_type = 'document')`;

const INSERT_DOCUMENTS = `INSERT INTO fulltext_documents
  (doc_key, kind, source_url, status, http_status, fetched_at, content_hash, text,
   text_html, lang, headline, employer_name, application_url, document_json, bytes,
   duration_ms, error)
  SELECT doc_key, kind, source_url, status, http_status, fetched_at, content_hash, text,
         text_html, lang, headline, employer_name, application_url, document_json, bytes,
         duration_ms, error
  FROM fulltext_batch WHERE row_type = 'document' AND doc_key IS NOT NULL`;

const INSERT_FETCHES = `INSERT INTO fulltext_fetches
  (doc_key, attempted_at, status, http_status, duration_ms, error)
  SELECT doc_key, attempted_at, status, http_status, duration_ms, error
  FROM fulltext_batch WHERE row_type = 'fetch' AND doc_key IS NOT NULL`;

/**
 * Writes one batch to NDJSON, loads it with explicit columns, and replaces
 * the affected rows in one transaction. Vectorized delete + insert, never
 * row-wise updates.
 */
export async function flushBatch(
  connection: DuckDBConnection,
  rows: readonly BatchRow[],
  tmpDir: string,
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await mkdir(tmpDir, { recursive: true });
  const file = path.join(tmpDir, `fulltext-${randomUUID()}.ndjson`);
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');

  try {
    await connection.run('BEGIN');
    await connection.run(LOAD, { path: file });
    await connection.run(DELETE_TARGETS);
    await connection.run(INSERT_TARGETS);
    await connection.run(DELETE_UNSUPPORTED);
    await connection.run(INSERT_UNSUPPORTED);
    await connection.run(DELETE_DOCUMENTS);
    await connection.run(INSERT_DOCUMENTS);
    await connection.run(INSERT_FETCHES);
    await connection.run('COMMIT');
  } catch (error) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The connection may already be unusable; the original error matters more.
    }
    throw error;
  } finally {
    await rm(file, { force: true });
  }
}
