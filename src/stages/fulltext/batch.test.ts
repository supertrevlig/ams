import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import {
  flushBatch,
  toTimestamp,
  type BatchRow,
  type DocumentBatchRow,
} from './batch.ts';

function documentRow(overrides: Partial<DocumentBatchRow> = {}): DocumentBatchRow {
  return {
    row_type: 'document',
    doc_key: 'pb:111',
    kind: 'platsbanken',
    source_url: 'https://api.test/ad/111',
    status: 'ok',
    http_status: 200,
    fetched_at: toTimestamp(new Date()),
    content_hash: 'hash-one',
    text: 'First text',
    text_html: '<p>First text</p>',
    lang: null,
    headline: 'Headline',
    employer_name: 'Employer',
    application_url: 'https://example.com/apply',
    document_json: { id: '111', description: { text: 'First text' } },
    bytes: 10,
    duration_ms: 5,
    error: null,
    ...overrides,
  };
}

test('loads a batch and replaces documents on reflush', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-batch-'));
  const db = await openDb({ path: ':memory:' });
  try {
    const at = toTimestamp(new Date());
    const rows: BatchRow[] = [
      {
        row_type: 'target',
        ad_id: 'ad-1',
        doc_key: 'pb:111',
        kind: 'platsbanken',
        target_url: 'https://api.test/ad/111',
        source_canonical_hash: 'h1',
        source_resolution_hash: 'r1',
        resolved_at: at,
      },
      documentRow(),
      {
        row_type: 'fetch',
        doc_key: 'pb:111',
        attempted_at: at,
        status: 'ok',
        http_status: 200,
        duration_ms: 5,
        error: null,
      },
    ];
    await flushBatch(db.connection, rows, dir);

    const targets = await db.connection.runAndReadAll(
      'SELECT ad_id, doc_key FROM fulltext_targets',
    );
    assert.deepEqual(targets.getRows(), [['ad-1', 'pb:111']]);

    const documents = await db.connection.runAndReadAll(`
      SELECT doc_key, status, text, json_type(document_json),
             json_extract_string(document_json, '$.id')
      FROM fulltext_documents
    `);
    assert.deepEqual(documents.getRows(), [['pb:111', 'ok', 'First text', 'OBJECT', '111']]);

    const fetches = await db.connection.runAndReadAll('SELECT count(*) FROM fulltext_fetches');
    assert.equal(Number(fetches.getRows()[0][0]), 1);

    await flushBatch(db.connection, [documentRow({ text: 'Second text' })], dir);
    const replaced = await db.connection.runAndReadAll('SELECT text FROM fulltext_documents');
    assert.deepEqual(replaced.getRows(), [['Second text']]);
    const counts = await db.connection.runAndReadAll(`
      SELECT (SELECT count(*) FROM fulltext_documents),
             (SELECT count(*) FROM fulltext_targets),
             (SELECT count(*) FROM fulltext_fetches)
    `);
    assert.deepEqual(
      counts.getRows()[0].map((value) => Number(value)),
      [1, 1, 1],
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('empty batch is a no-op', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-batch-'));
  const db = await openDb({ path: ':memory:' });
  try {
    await flushBatch(db.connection, [], dir);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
