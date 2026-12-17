import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import {
  assertSearchSchema,
  resolveSkills,
  searchAds,
  searchHint,
  type SearchParams,
} from './query.ts';

const instance = await DuckDBInstance.create(':memory:');
const connection = await instance.connect();
after(() => {
  connection.closeSync();
  instance.closeSync();
});

async function run(sql: string): Promise<void> {
  await connection.run(sql);
}

const ADDRESS_COLUMNS = `STRUCT(municipality VARCHAR, region VARCHAR, country VARCHAR)[]`;

function address(municipality: string, region: string): string {
  return `[{'municipality': '${municipality}', 'region': '${region}', 'country': 'Sverige'}]`;
}

await run(`
  CREATE TABLE ads (
    id VARCHAR,
    headline VARCHAR,
    employer_name VARCHAR,
    employment_type VARCHAR,
    date_posted DATE,
    application_deadline TIMESTAMP,
    valid_through DATE,
    is_valid BOOLEAN,
    workplace_addresses ${ADDRESS_COLUMNS},
    url VARCHAR,
    brief_description VARCHAR
  );
  CREATE TABLE jobs_deduped AS SELECT * FROM ads;

  CREATE TABLE ad_embeddings (
    ad_id VARCHAR,
    model VARCHAR,
    vector FLOAT[]
  );
  CREATE TABLE ad_occupations (
    ad_id VARCHAR,
    concept_id VARCHAR,
    occupation_name VARCHAR,
    ssyk_lvl4 VARCHAR
  );
  CREATE TABLE ad_documents (
    ad_id VARCHAR,
    application_url VARCHAR,
    text VARCHAR
  );
  CREATE TABLE ad_skills (
    ad_id VARCHAR,
    skill_id VARCHAR,
    skill_label VARCHAR,
    status VARCHAR
  );
  CREATE TABLE ad_requirements (
    ad_id VARCHAR,
    requirements_stated BOOLEAN,
    entry_level BOOLEAN,
    entry_level_confidence DOUBLE,
    experience_required BOOLEAN,
    experience_min_years INTEGER,
    required_items JSON,
    preferred_items JSON
  );
  CREATE TABLE skill_concepts (
    concept_id VARCHAR,
    preferred_label VARCHAR,
    deprecated BOOLEAN
  );
  CREATE TABLE skill_terms (
    concept_id VARCHAR,
    term VARCHAR,
    normalized VARCHAR,
    kind VARCHAR
  );
  CREATE TABLE occupation_concepts (
    concept_id VARCHAR,
    preferred_label VARCHAR,
    ssyk_lvl4 VARCHAR,
    deprecated BOOLEAN
  );
  CREATE TABLE concept_vectors (
    concept_id VARCHAR,
    model VARCHAR,
    vector FLOAT[]
  );
  CREATE VIEW occupation_concept_embeddings AS SELECT * FROM concept_vectors;
`);

type Row = readonly [
  string,
  string,
  string,
  string,
  string | null,
  string | null,
  string,
];

const rows: Row[] = [
  ['a', 'Developer', 'Stockholm', address('Stockholm', 'Stockholms län'), '2099-01-01 00:00:00', null, '2026-12-01'],
  ['b', 'Nurse', 'Göteborg', address('Göteborg', 'Västra Götalands län'), '2099-01-01 00:00:00', null, '2026-12-02'],
  ['c', 'Developer', 'Stockholm', address('Stockholm', 'Stockholms län'), '2000-01-01 00:00:00', null, '2026-12-03'],
  ['d', 'Developer', 'Remote', '[]', '2099-01-01 00:00:00', null, '2026-12-04'],
  ['e', 'Developer', 'Stockholm', address('Stockholm', 'Stockholms län'), null, '2000-01-01', '2026-12-05'],
  ['f', 'Developer', 'Stockholm', address('Stockholm', 'Stockholms län'), '2099-01-01 00:00:00', null, '2026-12-06'],
  ['g', 'Developer', 'Stockholm', address('Stockholm', 'Stockholms län'), '2099-01-01 00:00:00', null, '2026-12-06'],
  ['h', 'Developer', 'Stockholm', address('Stockholm', 'Stockholms län'), '2099-01-01 00:00:00', null, '2026-12-07'],
];

function insertRows(table: string, selected: Row[]): string {
  return `
    INSERT INTO ${table} VALUES
    ${selected
      .map(
        ([id, headline, employer, addr, deadline, validThrough, posted]) => `(
          '${id}',
          '${headline}',
          '${employer}',
          'Vanlig anställning',
          DATE '${posted}',
          ${deadline === null ? 'NULL' : `TIMESTAMP '${deadline}'`},
          ${validThrough === null ? 'NULL' : `DATE '${validThrough}'`},
          true,
          ${addr},
          'https://example.test/${id}',
          'Snippet for ${id}'
        )`,
      )
      .join(',\n')}
  `;
}

await run(insertRows('ads', rows));
const deduped = rows.filter(([id]) => id !== 'f');
await run(insertRows('jobs_deduped', deduped));

await run(`
  INSERT INTO ad_embeddings VALUES
    ('a', 'Xenova/bge-m3', [1.0, 0.0, 0.0, 0.0]),
    ('b', 'Xenova/bge-m3', [0.0, 1.0, 0.0, 0.0]),
    ('c', 'Xenova/bge-m3', [0.9, 0.1, 0.0, 0.0]),
    ('d', 'Xenova/bge-m3', [0.8, 0.2, 0.0, 0.0]),
    ('e', 'Xenova/bge-m3', [0.7, 0.3, 0.0, 0.0]),
    ('f', 'Xenova/bge-m3', [0.6, 0.4, 0.0, 0.0]),
    ('g', 'Xenova/bge-m3', [0.5, 0.5, 0.0, 0.0]),
    ('h', 'Xenova/bge-m3', [1.0, 0.0, 0.0, 0.0]);

  INSERT INTO ad_documents VALUES
    ('a', 'www.apply.test/job', 'Full text for a'),
    ('b', 'https://apply.test/b', NULL);

  INSERT INTO ad_skills VALUES
    ('a', 'java', 'Java, programmeringsspråk', 'required'),
    ('a', 'python', 'Python, programmeringsspråk', 'preferred'),
    ('a', 'go', 'Go, programmeringsspråk', 'mentioned'),
    ('b', 'python', 'Python, programmeringsspråk', 'required'),
    ('c', 'java', 'Java, programmeringsspråk', 'required'),
    ('h', 'go', 'Go, programmeringsspråk', 'required');

  INSERT INTO ad_requirements VALUES
    ('a', true, true, 0.9, false, NULL,
      '[{"category":"experience","value":"3 års erfarenhet"},{"category":"education","value":"högskoleutbildning"}]',
      '[{"category":"license","value":"körkort B"}]'),
    ('b', true, false, 0.0, true, 5,
      '[{"category":"experience","value":"5 års erfarenhet"}]', '[]'),
    ('c', false, false, 0.0, NULL, NULL, '[]', '[]'),
    ('g', false, false, 0.0, NULL, NULL, '[]', '[]'),
    ('h', true, true, 0.6, NULL, NULL, '[]', '[]');

  INSERT INTO skill_concepts VALUES
    ('java', 'Java, programmeringsspråk', false),
    ('python', 'Python, programmeringsspråk', false),
    ('go', 'Go, programmeringsspråk', false);

  INSERT INTO skill_terms VALUES
    ('java', 'Java', 'java', 'alternative'),
    ('java', 'Java, programmeringsspråk', 'java programmeringssprak', 'preferred'),
    ('python', 'Python', 'python', 'alternative'),
    ('python', 'Python, programmeringsspråk', 'python programmeringssprak', 'preferred'),
    ('go', 'Go, programmeringsspråk', 'go programmeringssprak', 'preferred');

  INSERT INTO ad_occupations VALUES
    ('a', 'c1', 'Systemutvecklare', '2512'),
    ('b', 'c2', 'Sjuksköterska', '2221'),
    ('c', 'c1', 'Systemutvecklare', '2512'),
    ('d', 'c1', 'Systemutvecklare', '2512'),
    ('e', 'c1', 'Systemutvecklare', '2512'),
    ('f', 'c1', 'Systemutvecklare', '2512'),
    ('g', 'c1', 'Systemutvecklare', '2512'),
    ('h', 'c1', 'Systemutvecklare', '2512');

  INSERT INTO occupation_concepts VALUES
    ('c1', 'Systemutvecklare', '2512', false),
    ('c2', 'Sjuksköterska', '2221', false),
    ('c1-deprecated', 'Gammal utvecklare', '2512', true);

  INSERT INTO concept_vectors VALUES
    ('c1', 'Xenova/bge-m3', [1.0, 0.0, 0.0, 0.0]),
    ('c2', 'Xenova/bge-m3', [0.0, 1.0, 0.0, 0.0]),
    ('c1-deprecated', 'Xenova/bge-m3', [1.0, 0.0, 0.0, 0.0]);
`);

const stockholm = {
  kind: 'municipality' as const,
  name: 'Stockholm',
  region: 'Stockholms län',
};

function params(overrides: Partial<SearchParams> = {}): SearchParams {
  return {
    vector: [1, 0, 0, 0],
    location: stockholm,
    includeExpired: false,
    includeUnknownLocation: false,
    dedupe: true,
    minScore: null,
    skillIds: [],
    entryLevel: false,
    maxExperience: null,
    includeUnknownRequirements: false,
    limit: 10,
    offset: 0,
    ...overrides,
  };
}

function ids(results: Awaited<ReturnType<typeof searchAds>>['results']): string[] {
  return results.map((result) => result.ad_id);
}

test('ranks live Stockholm ads by similarity, then date', async () => {
  const { candidates, results } = await searchAds(connection, params());
  assert.equal(candidates, 3);
  assert.deepEqual(ids(results), ['h', 'a', 'g']);
  assert.equal(results[0].rank, 1);
  assert.ok(results[0].score !== null && Math.abs(results[0].score - 1) < 1e-6);
  assert.equal(results[0].municipality, 'Stockholm');
  assert.deepEqual(results[0].occupation, {
    concept_id: 'c1',
    name: 'Systemutvecklare',
    ssyk_lvl4: '2512',
  });
  const ad = results.find((result) => result.ad_id === 'a');
  assert.equal(ad?.application_url, 'https://www.apply.test/job');
  assert.equal(ad?.fulltext, 'Full text for a');
  assert.equal(results.find((result) => result.ad_id === 'h')?.fulltext, null);
});

test('loads required, preferred and optional requirements and skills', async () => {
  const { results } = await searchAds(connection, params());
  const summaries = new Map(results.map((result) => [result.ad_id, result.requirements]));
  assert.deepEqual(summaries.get('a'), {
    required: [
      '3 års erfarenhet',
      'högskoleutbildning',
      'Java, programmeringsspråk',
    ],
    preferred: ['körkort B', 'Python, programmeringsspråk'],
    optional: ['Go, programmeringsspråk'],
  });
  assert.deepEqual(summaries.get('g'), {
    required: null,
    preferred: null,
    optional: null,
  });
});

test('includes expired ads only when asked', async () => {
  const { candidates, results } = await searchAds(
    connection,
    params({ includeExpired: true }),
  );
  assert.equal(candidates, 5);
  const found = ids(results);
  assert.ok(found.includes('c'));
  assert.ok(found.includes('e'));
});

test('includes ads without an address only when asked', async () => {
  const { candidates, results } = await searchAds(
    connection,
    params({ includeUnknownLocation: true }),
  );
  assert.equal(candidates, 4);
  const found = ids(results);
  assert.ok(found.includes('d'));
});

test('uses the raw ads table with --no-dedupe', async () => {
  const { candidates, results } = await searchAds(connection, params({ dedupe: false }));
  assert.equal(candidates, 4);
  assert.ok(ids(results).includes('f'));
});

test('applies a minimum score', async () => {
  const { candidates, results } = await searchAds(
    connection,
    params({ minScore: 0.8 }),
  );
  assert.equal(candidates, 2);
  assert.deepEqual(ids(results), ['h', 'a']);
});

test('browses by date when there is no query vector', async () => {
  const { candidates, results } = await searchAds(connection, params({ vector: null }));
  assert.equal(candidates, 3);
  assert.deepEqual(ids(results), ['h', 'g', 'a']);
  assert.equal(results[0].score, null);

  const oldest = await searchAds(
    connection,
    params({ vector: null, dateOrder: 'oldest' }),
  );
  assert.deepEqual(ids(oldest.results), ['a', 'g', 'h']);
});

test('limits results without changing the candidate count', async () => {
  const { candidates, results } = await searchAds(connection, params({ limit: 2 }));
  assert.equal(candidates, 3);
  assert.equal(results.length, 2);
});

test('pages with offset and keeps global ranks', async () => {
  const { candidates, results } = await searchAds(
    connection,
    params({ limit: 2, offset: 1 }),
  );
  assert.equal(candidates, 3);
  assert.deepEqual(ids(results), ['a', 'g']);
  assert.deepEqual(results.map((result) => result.rank), [2, 3]);

  const beyond = await searchAds(connection, params({ offset: 10 }));
  assert.equal(beyond.candidates, 3);
  assert.equal(beyond.results.length, 0);
});

test('resolves skills, aliases and ambiguity', async () => {
  const java = await resolveSkills(connection, ['Java']);
  assert.deepEqual(java, [
    {
      input: 'Java',
      concept_id: 'java',
      label: 'Java, programmeringsspråk',
    },
  ]);
  const go = await resolveSkills(connection, ['golang']);
  assert.equal(go[0]?.concept_id, 'go');
  await assert.rejects(
    () => resolveSkills(connection, ['Missing']),
    /unknown skill/,
  );
});

test('filters by skill with OR semantics', async () => {
  const java = await searchAds(
    connection,
    params({ location: null, skillIds: ['java'], includeExpired: true }),
  );
  assert.deepEqual(ids(java.results), ['a', 'c']);
  const both = await searchAds(
    connection,
    params({ location: null, skillIds: ['java', 'python'], includeExpired: true }),
  );
  assert.deepEqual(ids(both.results), ['a', 'c', 'b']);
});

test('filters entry level and unknown requirements', async () => {
  const strict = await searchAds(
    connection,
    params({ location: null, entryLevel: true }),
  );
  assert.deepEqual(ids(strict.results), ['a']);

  const withUnknown = await searchAds(
    connection,
    params({
      location: null,
      entryLevel: true,
      includeUnknownRequirements: true,
    }),
  );
  assert.deepEqual(ids(withUnknown.results).sort(), ['a', 'd', 'g']);
});

test('filters maximum experience and unknown requirements', async () => {
  const strict = await searchAds(
    connection,
    params({ location: null, maxExperience: 3 }),
  );
  assert.deepEqual(ids(strict.results), ['a']);

  const withUnknown = await searchAds(
    connection,
    params({
      location: null,
      maxExperience: 3,
      includeUnknownRequirements: true,
    }),
  );
  assert.deepEqual(ids(withUnknown.results).sort(), ['a', 'd', 'g', 'h']);
});

test('finds the nearest active concept as a hint', async () => {
  const developer = await searchHint(connection, [1, 0, 0, 0]);
  assert.equal(developer?.concept_id, 'c1');
  assert.equal(developer?.name, 'Systemutvecklare');

  const nurse = await searchHint(connection, [0, 1, 0, 0]);
  assert.equal(nurse?.concept_id, 'c2');
});

test('accepts the published schema and embedding model', async () => {
  await assertSearchSchema(connection);
});
