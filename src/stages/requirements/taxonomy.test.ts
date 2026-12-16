import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb } from '../../db.ts';
import {
  SKILL_CATALOG_MAX_AGE_MS,
  createSkillTaxonomyClient,
  ensureSkillCatalog,
  normalizeSkillTerm,
  readSkillCatalog,
  readSkillCatalogMeta,
  skillCatalogHash,
  skillCatalogNeeded,
  storeSkillCatalog,
  type SkillCatalog,
  type SkillConceptRow,
  type SkillTermRow,
} from './taxonomy.ts';

function concept(
  id: string,
  label: string,
  alternatives: string[] = [],
  extra: Partial<SkillConceptRow> = {},
): SkillConceptRow {
  return {
    concept_id: id,
    preferred_label: label,
    definition: label,
    deprecated: false,
    replaced_by: null,
    ...extra,
  };
}

function catalog(
  concepts: SkillConceptRow[],
  fetchedAt = '2026-12-16T10:00:00Z',
): SkillCatalog {
  const terms: SkillTermRow[] = [];
  for (const entry of concepts) {
    terms.push({
      concept_id: entry.concept_id,
      term: entry.preferred_label,
      kind: 'preferred',
      normalized: normalizeSkillTerm(entry.preferred_label),
    });
  }
  return {
    concepts,
    terms,
    pages: 1,
    fetchedAt,
    source: 'test',
    hash: skillCatalogHash(concepts, terms),
  };
}

async function withConnection<T>(
  fn: (connection: DuckDBConnection) => Promise<T>,
): Promise<T> {
  const db = await openDb({ path: ':memory:' });
  try {
    return await fn(db.connection);
  } finally {
    db.close();
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

void test('normalizes skill terms without collapsing C# or C++', () => {
  assert.equal(normalizeSkillTerm('C#'), 'c#');
  assert.equal(normalizeSkillTerm('C #'), 'c#');
  assert.equal(normalizeSkillTerm('C++'), 'c++');
  assert.equal(normalizeSkillTerm('C ++'), 'c++');
  assert.equal(normalizeSkillTerm('.NET'), '.net');
  assert.equal(normalizeSkillTerm('Node.js'), 'node.js');
  assert.equal(normalizeSkillTerm('CI/CD'), 'ci/cd');
  assert.equal(normalizeSkillTerm('Front-end'), 'front-end');
  assert.equal(
    normalizeSkillTerm('Python, programmeringsspråk'),
    'python programmeringssprak',
  );
});

void test('hashes catalogs independent of input order', () => {
  const a = concept('a', 'Java, programmeringsspråk');
  const b = concept('b', 'Python, programmeringsspråk');
  const terms: SkillTermRow[] = [
    { concept_id: 'a', term: 'Java', kind: 'alternative', normalized: 'java' },
    { concept_id: 'b', term: 'Python', kind: 'alternative', normalized: 'python' },
  ];
  const first = skillCatalogHash([a, b], terms);
  const second = skillCatalogHash([b, a], [...terms].reverse());
  assert.equal(first, second);
  assert.notEqual(first, skillCatalogHash([{ ...a, preferred_label: 'Java' }, b], terms));
});

void test('detects stale and missing skill catalogs', () => {
  const now = new Date('2026-12-16T10:00:00Z');
  assert.equal(skillCatalogNeeded(null, false, now), true);
  assert.equal(skillCatalogNeeded('2026-12-16T09:00:00Z', false, now), false);
  assert.equal(
    skillCatalogNeeded('2026-11-01T00:00:00Z', false, now),
    true,
  );
  assert.equal(skillCatalogNeeded('2026-12-16T09:00:00Z', true, now), true);
  assert.equal(
    skillCatalogNeeded(
      '2026-12-16T09:00:00Z',
      false,
      new Date(now.getTime() + SKILL_CATALOG_MAX_AGE_MS + 1),
    ),
    true,
  );
});

void test('fetches and paginates skill concepts', async () => {
  const pageSize = 2;
  const pages = [
    [
      {
        id: 'J',
        preferred_label: 'Java, programmeringsspråk',
        alternative_labels: ['Java'],
        definition: 'Java',
        deprecated: false,
        replaced_by: [],
      },
      {
        id: 'P',
        preferred_label: 'Python, programmeringsspråk',
        alternative_labels: ['Python'],
        definition: 'Python',
        deprecated: false,
        replaced_by: [],
      },
    ],
    [
      {
        id: 'C',
        preferred_label: 'C#, programmeringsspråk',
        alternative_labels: ['Csharp', 'C #'],
        definition: 'C#',
        deprecated: false,
        replaced_by: [],
      },
    ],
  ];
  let calls = 0;
  const client = createSkillTaxonomyClient({
    pageSize,
    attempts: 1,
    fetchImpl: async (input) => {
      calls += 1;
      const query = new URL(String(input)).searchParams.get('query') ?? '';
      const offset = Number(/offset: (\d+)/.exec(query)?.[1] ?? 0);
      return jsonResponse({
        data: { concepts: pages[offset / pageSize] ?? [] },
      });
    },
  });

  const result = await client.fetchAll();
  assert.equal(calls, 2);
  assert.equal(result.pages, 2);
  assert.deepEqual(
    result.concepts.map((entry) => entry.concept_id),
    ['J', 'P', 'C'],
  );
  assert.equal(result.terms.length, 7);
  const cSharp = result.terms.filter((term) => term.concept_id === 'C');
  assert.deepEqual(
    cSharp.map((term) => term.normalized),
    ['c# programmeringssprak', 'csharp', 'c#'],
  );
  assert.match(result.hash, /^[0-9a-f]{32}$/);
});

void test('retries 5xx and rejects GraphQL errors', async () => {
  let calls = 0;
  const retryClient = createSkillTaxonomyClient({
    pageSize: 2,
    attempts: 2,
    backoffMs: 1,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: 'temporary' }, 500);
      }
      return jsonResponse({ data: { concepts: [] } });
    },
  });
  const result = await retryClient.fetchAll();
  assert.equal(calls, 2);
  assert.equal(result.concepts.length, 0);

  const errorClient = createSkillTaxonomyClient({
    attempts: 1,
    fetchImpl: async () => jsonResponse({ errors: [{ message: 'boom' }] }),
  });
  await assert.rejects(errorClient.fetchAll(), /skill taxonomy query failed: boom/);
});

void test('stores, reads and refreshes the catalog cache', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-skills-'));
  try {
    await withConnection(async (connection) => {
      const first = catalog([
        concept('J', 'Java, programmeringsspråk'),
        concept('P', 'Python, programmeringsspråk'),
      ]);
      await storeSkillCatalog(connection, first, dir);

      const meta = await readSkillCatalogMeta(connection);
      assert.equal(meta.fetchedAt, first.fetchedAt);
      assert.equal(meta.hash, first.hash);
      assert.equal(meta.concepts, 2);
      assert.equal(meta.terms, 2);
      assert.equal(meta.pages, 1);

      const loaded = await readSkillCatalog(connection);
      assert.equal(loaded?.concepts.length, 2);
      assert.equal(loaded?.terms.length, 2);
      assert.equal(loaded?.hash, first.hash);

      let fetches = 0;
      const fresh = await ensureSkillCatalog(
        connection,
        { refresh: false, dryRun: false },
        {
          fetchCatalog: async () => {
            fetches += 1;
            return first;
          },
          tmpDir: dir,
          now: new Date(first.fetchedAt),
        },
      );
      assert.equal(fresh.refreshed, false);
      assert.equal(fresh.stale, false);
      assert.equal(fetches, 0);

      const next = catalog(
        [
          concept('J', 'Java, programmeringsspråk'),
          concept('K', 'Kotlin, programmeringsspråk'),
        ],
        '2027-01-20T10:00:00Z',
      );
      fetches = 0;
      const refreshed = await ensureSkillCatalog(
        connection,
        { refresh: false, dryRun: false },
        {
          fetchCatalog: async () => {
            fetches += 1;
            return next;
          },
          tmpDir: dir,
          now: new Date(
            Date.parse(first.fetchedAt) + SKILL_CATALOG_MAX_AGE_MS + 1,
          ),
        },
      );
      assert.equal(refreshed.refreshed, true);
      assert.equal(fetches, 1);
      assert.equal(refreshed.catalog?.hash, next.hash);
      assert.equal((await readSkillCatalog(connection))?.hash, next.hash);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

void test('rejects a dry run without a cached catalog', async () => {
  await withConnection(async (connection) => {
    await assert.rejects(
      ensureSkillCatalog(
        connection,
        { refresh: false, dryRun: true },
        {
          fetchCatalog: async () => {
            throw new Error('should not fetch');
          },
          tmpDir: '/tmp/opencode',
        },
      ),
      /skill catalog not loaded/,
    );
  });
});
