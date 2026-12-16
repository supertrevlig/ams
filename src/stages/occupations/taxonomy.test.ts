import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../../db.ts';
import { normalizeLabel } from './normalize.ts';
import {
  createTaxonomyClient,
  storeTaxonomy,
  type TaxonomySnapshot,
} from './taxonomy.ts';

function concept(
  id: string,
  label: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    preferred_label: label,
    alternative_labels: [],
    deprecated: false,
    definition: null,
    broader: [],
    related: [],
    replaced_by: [],
    substituted_by: [],
    ...extra,
  };
}

const A = concept('A', 'Systemutvecklare', {
  alternative_labels: ['Programmerare'],
  definition: 'Utvecklar system.',
  broader: [
    {
      id: 'S1',
      type: 'ssyk-level-4',
      preferred_label: 'Mjukvaru- och systemutvecklare m.fl.',
      ssyk_code_2012: '2512',
      broader: [{ id: 'F1', type: 'occupation-field', preferred_label: 'Data/IT' }],
    },
    {
      id: 'I1',
      type: 'isco-level-4',
      preferred_label: 'Systemutvecklare och analytiker',
      isco_code_08: '2511',
      broader: [],
    },
  ],
  related: [
    { id: 'J1', type: 'job-title', preferred_label: 'Software Engineer' },
    { id: 'K1', type: 'keyword', preferred_label: 'Programmering' },
  ],
});

const B = concept('B', 'Butikssäljare, dagligvaror', {
  deprecated: true,
  broader: [
    {
      id: 'S2',
      type: 'ssyk-level-4',
      preferred_label: 'Butikspersonal',
      ssyk_code_2012: '5221',
      broader: [],
    },
  ],
  related: [{ id: 'J2', type: 'job-title', preferred_label: 'Butiksmedarbetare' }],
  replaced_by: [{ id: 'C' }],
  substituted_by: [{ id: 'C' }, { id: 'D' }],
});

const C = concept('C', 'Butiksmedarbetare', {
  broader: [
    {
      id: 'S2',
      type: 'ssyk-level-4',
      preferred_label: 'Butikspersonal',
      ssyk_code_2012: '5221',
      broader: [
        {
          id: 'F2',
          type: 'occupation-field',
          preferred_label: 'Försäljning, inköp, marknadsföring',
        },
      ],
    },
  ],
});

function pageFetchHandler(pages: unknown[]): {
  fetchImpl: typeof fetch;
  calls: () => number;
} {
  let calls = 0;
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    calls += 1;
    const url = new URL(input.toString());
    const query = url.searchParams.get('query') ?? '';
    const offset = Number(/offset:\s*(\d+)/.exec(query)?.[1] ?? 0);
    const index = Math.floor(offset / 2);
    return new Response(JSON.stringify(pages[index] ?? { data: { concepts: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl: fetchImpl as typeof fetch, calls: () => calls };
}

test('fetches all pages and parses concepts, terms and relations', async () => {
  const handler = pageFetchHandler([
    { data: { concepts: [A, B] } },
    { data: { concepts: [C] } },
  ]);
  const client = createTaxonomyClient({
    pageSize: 2,
    attempts: 2,
    backoffMs: 1,
    fetchImpl: handler.fetchImpl,
  });

  const snapshot = await client.fetchAll();
  assert.equal(handler.calls(), 2);
  assert.equal(snapshot.pages, 2);
  assert.equal(snapshot.concepts.length, 3);
  assert.equal(snapshot.terms.length, 7);
  assert.equal(snapshot.relations.length, 5);

  const a = snapshot.concepts.find((row) => row.concept_id === 'A');
  assert.ok(a !== undefined);
  assert.equal(a.ssyk_lvl4, '2512');
  assert.equal(a.ssyk_label, 'Mjukvaru- och systemutvecklare m.fl.');
  assert.equal(a.isco_lvl4, '2511');
  assert.equal(a.occupation_field, 'Data/IT');
  assert.equal(a.definition, 'Utvecklar system.');

  const b = snapshot.concepts.find((row) => row.concept_id === 'B');
  assert.ok(b !== undefined);
  assert.equal(b.deprecated, true);
  assert.equal(b.replaced_by, 'C');
  assert.equal(b.ssyk_lvl4, '5221');

  const c = snapshot.concepts.find((row) => row.concept_id === 'C');
  assert.ok(c !== undefined);
  assert.equal(c.occupation_field, 'Försäljning, inköp, marknadsföring');
  assert.equal(c.occupation_field_id, 'F2');

  const terms = snapshot.terms.map((row) => `${row.concept_id}:${row.kind}:${row.term}`);
  assert.ok(terms.includes('A:alternative:Programmerare'));
  assert.ok(terms.includes('A:job_title:Software Engineer'));
  assert.ok(terms.includes('A:keyword:Programmering'));
  assert.ok(terms.includes('B:job_title:Butiksmedarbetare'));

  const software = snapshot.terms.find((row) => row.term === 'Software Engineer');
  assert.ok(software !== undefined);
  assert.equal(software.normalized, 'software engineer');

  const relation = snapshot.relations.find(
    (row) => row.from_id === 'B' && row.relation === 'substituted_by' && row.to_id === 'D',
  );
  assert.ok(relation !== undefined);
});

test('rejects a catalog when the last allowed page is full', async () => {
  const handler = pageFetchHandler([
    { data: { concepts: [A, B] } },
    { data: { concepts: [C, concept('D', 'Sjuksköterska')] } },
  ]);
  const client = createTaxonomyClient({
    pageSize: 2,
    maxPages: 2,
    fetchImpl: handler.fetchImpl,
  });
  await assert.rejects(client.fetchAll(), /taxonomy page limit reached \(2\)/);
  assert.equal(handler.calls(), 2);
});

test('accepts a short page at the page limit', async () => {
  const handler = pageFetchHandler([
    { data: { concepts: [A, B] } },
    { data: { concepts: [C] } },
  ]);
  const snapshot = await createTaxonomyClient({
    pageSize: 2,
    maxPages: 2,
    fetchImpl: handler.fetchImpl,
  }).fetchAll();
  assert.equal(snapshot.pages, 2);
  assert.equal(snapshot.concepts.length, 3);
  assert.equal(handler.calls(), 2);
});

test('normalizes Swedish labels for matching', () => {
  assert.equal(normalizeLabel('  Systemutvecklare/Programmerare  '), 'systemutvecklare programmerare');
  assert.equal(normalizeLabel('Övriga yrken'), 'ovriga yrken');
  assert.equal(normalizeLabel('Cnc- operatör'), 'cnc operator');
  assert.equal(normalizeLabel('Data/IT'), 'data it');
});

test('stores the taxonomy and joins ad assignments', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-taxonomy-'));
  const db = await openDb({ path: ':memory:' });
  try {
    const handler = pageFetchHandler([
      { data: { concepts: [A, B] } },
      { data: { concepts: [C] } },
    ]);
    const client = createTaxonomyClient({
      pageSize: 2,
      attempts: 2,
      backoffMs: 1,
      fetchImpl: handler.fetchImpl,
    });
    const snapshot: TaxonomySnapshot = await client.fetchAll();
    await storeTaxonomy(db.connection, snapshot, dir);

    const counts = await db.connection.runAndReadAll(`
      SELECT (SELECT count(*) FROM occupations_concepts),
             (SELECT count(*) FROM occupations_terms),
             (SELECT count(*) FROM occupations_relations),
             (SELECT count(*) FROM occupations_meta),
             (SELECT count(*) FROM occupation_concepts)
    `);
    assert.deepEqual(
      counts.getRows()[0].map((value) => Number(value)),
      [3, 7, 5, 6, 3],
    );

    const meta = await db.connection.runAndReadAll(
      "SELECT key, value FROM occupations_meta WHERE key IN ('taxonomy_concepts', 'taxonomy_active', 'taxonomy_pages', 'taxonomy_terms') ORDER BY key",
    );
    assert.deepEqual(meta.getRows(), [
      ['taxonomy_active', '2'],
      ['taxonomy_concepts', '3'],
      ['taxonomy_pages', '2'],
      ['taxonomy_terms', '7'],
    ]);

    const vectorType = await db.connection.runAndReadAll(
      "SELECT data_type FROM information_schema.columns WHERE table_name = 'occupations_embeddings' AND column_name = 'vector'",
    );
    assert.deepEqual(vectorType.getRows(), [['FLOAT[]']]);

    await db.connection.run(`
      INSERT INTO ingest_ads (id, url, canonical_hash, first_seen_snapshot, last_seen_snapshot)
      VALUES
        ('ad-1', 'https://example.com/1', 'h1', DATE '2026-12-14', DATE '2026-12-14'),
        ('ad-2', 'https://example.com/2', 'h2', DATE '2026-12-14', DATE '2026-12-14')
    `);
    await db.connection.run(`
      INSERT INTO occupations_assignments
        (ad_id, source_concept_id, concept_id, method, confidence, flags, source_hash, assigned_at)
      VALUES ('ad-1', 'A', 'A', 'source', 1.0, []::VARCHAR[], 'h1',
              TIMESTAMP '2026-12-15 00:00:00')
    `);

    const view = await db.connection.runAndReadAll(`
      SELECT ad_id, occupation_name, ssyk_lvl4, occupation_field, method
      FROM ad_occupations ORDER BY ad_id
    `);
    assert.deepEqual(view.getRows(), [
      ['ad-1', 'Systemutvecklare', '2512', 'Data/IT', 'source'],
      ['ad-2', null, null, null, null],
    ]);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('retries 5xx and gives up after the attempt budget', async () => {
  let calls = 0;
  const fetchImpl = async (): Promise<Response> => {
    calls += 1;
    if (calls === 1) {
      return new Response('busy', { status: 503 });
    }
    return new Response(JSON.stringify({ data: { concepts: [A] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const client = createTaxonomyClient({
    pageSize: 2,
    attempts: 3,
    backoffMs: 1,
    fetchImpl: fetchImpl as typeof fetch,
  });
  const snapshot = await client.fetchAll();
  assert.equal(calls, 2);
  assert.equal(snapshot.concepts.length, 1);

  let failures = 0;
  const failing = async (): Promise<Response> => {
    failures += 1;
    return new Response('boom', { status: 500 });
  };
  const failingClient = createTaxonomyClient({
    pageSize: 2,
    attempts: 2,
    backoffMs: 1,
    fetchImpl: failing as typeof fetch,
  });
  await assert.rejects(failingClient.fetchAll(), /taxonomy HTTP 500/);
  assert.equal(failures, 2);
});

test('rejects GraphQL errors', async () => {
  const fetchImpl = async (): Promise<Response> =>
    new Response(JSON.stringify({ errors: [{ message: 'bad query' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const client = createTaxonomyClient({
    attempts: 1,
    fetchImpl: fetchImpl as typeof fetch,
  });
  await assert.rejects(client.fetchAll(), /taxonomy query failed: bad query/);
});
