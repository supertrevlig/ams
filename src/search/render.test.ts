import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HINT_MIN_SCORE,
  renderJson,
  renderListJson,
  renderListText,
  renderText,
  renderUrls,
  truncateSnippet,
  wrapText,
  type ListResult,
  type SearchResult,
} from './render.ts';

function result(overrides: Partial<SearchResult> = {}): SearchResult {
  return {
    raw: 'utvecklare i Stockholm',
    parsed: {
      raw: 'utvecklare i Stockholm',
      semantic: 'utvecklare',
      location: {
        kind: 'municipality',
        name: 'Stockholm',
        region: 'Stockholms län',
      },
      textLocations: [
        { kind: 'municipality', name: 'Stockholm', region: 'Stockholms län' },
      ],
    },
    candidates: 3394,
    limit: 10,
    offset: 0,
    results: [
      {
        rank: 1,
        score: 0.712,
        ad_id: 'a',
        headline: 'Backend-utvecklare',
        employer_name: 'Acme AB',
        municipality: 'Stockholm',
        region: 'Stockholms län',
        address_count: 1,
        occupation: {
          concept_id: 'c1',
          name: 'Systemutvecklare',
          ssyk_lvl4: '2512',
        },
        employment_type: 'Vanlig anställning',
        date_posted: '2026-12-10',
        deadline: '2027-01-09',
        url: 'https://example.test/a',
        application_url: 'https://apply.test/a',
        snippet: 'Bygg API:er i TypeScript.',
        fulltext: 'Bygg API:er i TypeScript. Hela annonsens text.',
        requirements: {
          required: ['3 års erfarenhet', 'TypeScript, programmeringsspråk'],
          preferred: ['Docker, container-plattform'],
          optional: ['React'],
        },
      },
      {
        rank: 2,
        score: 0.645,
        ad_id: 'b',
        headline: 'Systemutvecklare',
        employer_name: 'Beta AB',
        municipality: 'Stockholm',
        region: 'Stockholms län',
        address_count: 1,
        occupation: {
          concept_id: 'c1',
          name: 'Systemutvecklare',
          ssyk_lvl4: '2512',
        },
        employment_type: 'Vanlig anställning',
        date_posted: '2026-12-09',
        deadline: '2027-01-09',
        url: 'https://example.test/b',
        application_url: null,
        snippet: 'Systemutvecklare sökes.',
        fulltext: null,
        requirements: {
          required: null,
          preferred: [],
          optional: [],
        },
      },
    ],
    hint: {
      concept_id: 'c1',
      name: 'Systemutvecklare',
      ssyk_lvl4: '2512',
      score: 0.61,
    },
    timings: { model_ms: 2100, embed_ms: 84, query_ms: 310 },
    device: 'cuda',
    includeExpired: false,
    dedupe: true,
    includeUnknownLocation: false,
    minScore: null,
    skills: [],
    entryLevel: false,
    maxExperience: null,
    includeUnknownRequirements: false,
    ...overrides,
  };
}

test('hides the score and shows the hint in normal output', () => {
  const text = renderText(result(), { explain: false });
  assert.match(text, /Backend-utvecklare/);
  assert.match(text, /Acme AB/);
  assert.match(text, /       link            https:\/\/apply\.test\/a/);
  assert.doesNotMatch(text, /       apply           /);
  assert.doesNotMatch(text, /       ad              /);
  assert.doesNotMatch(text, /https:\/\/example\.test\/a/);
  assert.match(text, /       id              a/);
  assert.match(text, /hint     Systemutvecklare \(SSYK 2512\)/);
  assert.doesNotMatch(text, /0\.712/);
});

test('prints each result field on its own row', () => {
  const text = renderText(result(), { explain: false });
  assert.match(text, /^    1  title           Backend-utvecklare$/m);
  assert.match(text, /       employer        Acme AB/);
  assert.match(text, /       location        Stockholm/);
  assert.match(text, /       type            Vanlig anställning/);
  assert.match(text, /       posted          2026-12-10/);
  assert.match(text, /       deadline        2027-01-09/);
  assert.doesNotMatch(text, /Acme AB · Stockholm/);
  assert.doesNotMatch(text, /Publicerad/);
});

test('renders combined qualifications in required, preferred, optional order without labels', () => {
  const text = renderText(result(), { explain: false });
  assert.match(
    text,
    /       qualifications  3 års erfarenhet\n                       TypeScript, programmeringsspråk\n                       Docker, container-plattform\n                       React/,
  );
  assert.match(text, /       qualifications  unknown/);
  assert.doesNotMatch(text, /       required /);
  assert.doesNotMatch(text, /       preferred /);
  assert.doesNotMatch(text, /       optional /);

  const empty = result({
    results: [
      {
        ...result().results[0],
        requirements: { required: [], preferred: [], optional: [] },
      },
    ],
  });
  assert.match(renderText(empty, { explain: false }), /       qualifications  —/);
});

test('shows scores, model and timings under --explain', () => {
  const text = renderText(result(), { explain: true });
  assert.match(text, /0\.712/);
  assert.match(text, /^    1  0\.712  title           Backend-utvecklare$/m);
  assert.match(text, /Xenova\/bge-m3 · 1024d · cuda/);
  assert.match(text, /timing   model 2\.1 s/);
  assert.match(text, /0\.61/);
});

test('suppresses a weak hint outside --explain', () => {
  const weak = result({
    hint: {
      concept_id: 'c1',
      name: 'Systemutvecklare',
      ssyk_lvl4: '2512',
      score: HINT_MIN_SCORE - 0.01,
    },
  });
  assert.doesNotMatch(renderText(weak, { explain: false }), /hint/);
  assert.match(renderText(weak, { explain: true }), /hint/);
});

test('requires result agreement for a moderate hint', () => {
  const hint = { ...result().hint!, score: 0.6 };
  const moderate = result({ hint });
  assert.match(renderText(moderate, { explain: false }), /hint/);

  const single = result({ results: [result().results[0]], hint });
  assert.doesNotMatch(renderText(single, { explain: false }), /hint/);
  assert.match(renderText(single, { explain: true }), /hint/);
});

test('shows one apply-first link with ad-page fallback', () => {
  const same = result({
    results: [
      {
        ...result().results[0],
        application_url: 'https://example.test/a',
      },
    ],
  });
  const text = renderText(same, { explain: false });
  assert.match(text, /       link            https:\/\/example\.test\/a/);
  assert.equal(text.match(/       link            /g)?.length, 1);

  const missing = result({
    results: [{ ...result().results[0], application_url: null }],
  });
  const missingText = renderText(missing, { explain: false });
  assert.match(missingText, /       link            https:\/\/example\.test\/a/);
  assert.equal(missingText.match(/       link            /g)?.length, 1);

  const none = result({
    results: [{ ...result().results[0], url: null, application_url: null }],
  });
  const noneText = renderText(none, { explain: false });
  assert.doesNotMatch(noneText, /       link            /);
});

test('paginates ranks and the shown range', () => {
  const page = result({
    offset: 10,
    results: [
      { ...result().results[0], rank: 11 },
      { ...result().results[1], rank: 12 },
    ],
  });
  const text = renderText(page, { explain: false });
  assert.match(text, /3,394 candidates · 11–12 shown/);
  assert.match(text, /   11  title           Backend-utvecklare/);
  assert.match(text, /   12  title           Systemutvecklare/);
  assert.doesNotMatch(text, /hint/);
  assert.match(renderText(page, { explain: true }), /hint/);
});

test('keeps the title column aligned for wide ranks', () => {
  const wide = result({
    results: [
      { ...result().results[0], rank: 100 },
      { ...result().results[1], rank: 12345 },
    ],
  });
  const text = renderText(wide, { explain: false });
  assert.match(text, /^  100  title           Backend-utvecklare$/m);
  assert.match(text, /^12345  title           Systemutvecklare$/m);
  const lines = text.split('\n');
  const titleLine = lines.find((line) => line.includes('title           Backend-utvecklare'))!;
  const employerLine = lines.find((line) => line.includes('employer        Acme AB'))!;
  assert.equal(titleLine.indexOf('title'), employerLine.indexOf('employer'));
});

test('renders apply-first urls without headers', () => {
  assert.equal(
    renderUrls(result().results),
    'https://apply.test/a\nhttps://example.test/b',
  );
  const none = result({
    results: [{ ...result().results[0], url: null, application_url: null }],
  });
  assert.equal(renderUrls(none.results), '');
});

test('reports an empty result set', () => {
  const text = renderText(result({ candidates: 0, results: [], hint: null }), {
    explain: false,
  });
  assert.match(text, /0 candidates · 0 shown/);
  assert.match(text, /no results/);
});

test('renders a stable JSON payload without the internal address count', () => {
  const payload = JSON.parse(renderJson(result())) as Record<string, unknown>;
  assert.deepEqual(Object.keys(payload), [
    'query',
    'candidates',
    'hint',
    'timings',
    'results',
  ]);
  const query = payload.query as Record<string, unknown>;
  assert.equal(query.semantic, 'utvecklare');
  assert.equal(query.live, true);
  assert.equal(query.deduped, true);
  assert.equal(query.limit, 10);
  assert.equal(query.offset, 0);
  const results = payload.results as Array<Record<string, unknown>>;
  assert.equal(results[0].score, 0.712);
  assert.equal(results[0].application_url, 'https://apply.test/a');
  assert.equal('address_count' in results[0], false);
  assert.deepEqual(results[0].requirements, {
    required: ['3 års erfarenhet', 'TypeScript, programmeringsspråk'],
    preferred: ['Docker, container-plattform'],
    optional: ['React'],
  });
  assert.deepEqual(results[1].requirements, {
    required: null,
    preferred: [],
    optional: [],
  });
});

test('renders skill and requirement filters', () => {
  const filtered = result({
    skills: [
      {
        input: 'Java',
        concept_id: 'java',
        label: 'Java, programmeringsspråk',
      },
    ],
    entryLevel: true,
    maxExperience: 2,
    includeUnknownRequirements: true,
  });
  const text = renderText(filtered, { explain: false });
  assert.match(text, /skills=Java, programmeringsspråk/);
  assert.match(text, /entry-level/);
  assert.match(text, /max-experience 2/);
  assert.match(text, /unknown requirements included/);

  const json = JSON.parse(renderJson(filtered)) as {
    query: Record<string, unknown>;
  };
  assert.deepEqual(json.query.skills, [
    {
      input: 'Java',
      concept_id: 'java',
      label: 'Java, programmeringsspråk',
    },
  ]);
  assert.equal(json.query.entryLevel, true);
  assert.equal(json.query.maxExperience, 2);
  assert.equal(json.query.includeUnknownRequirements, true);
});

test('wraps the fallback snippet into a labeled block capped at 100 content chars', () => {
  const sentence = Array.from(
    { length: 30 },
    (_, index) => `word${String(index).padStart(2, '0')}`,
  ).join(' ');
  const wrapped = result({
    results: [{ ...result().results[0], snippet: sentence, fulltext: null }],
  });
  const text = renderText(wrapped, { explain: false });
  const allLines = text.split('\n');
  const start = allLines.findIndex((line) => /^       text            word\d\d/.test(line));
  assert.ok(start >= 0);
  const snippetLines = allLines.slice(start);
  assert.ok(snippetLines.length > 1);
  for (const [index, line] of snippetLines.entries()) {
    assert.ok(
      line.length - 23 <= 100,
      `text content is ${line.length - 23} chars: ${line}`,
    );
    assert.ok(
      index === 0
        ? line.startsWith('       text            ')
        : line.startsWith('                       '),
    );
  }
  assert.equal(
    snippetLines.map((line) => line.slice(23)).join(' '),
    truncateSnippet(sentence),
  );
  assert.deepEqual(wrapText('x'.repeat(160)), [
    'x'.repeat(100),
    'x'.repeat(60),
  ]);
});

test('starts a new line at sentence-ending periods without splitting abbreviations', () => {
  assert.deepEqual(
    wrapText(
      'Första meningen. Andra meningen. Detta gäller t.ex. Java och Python. Sista meningen.',
    ),
    [
      'Första meningen.',
      'Andra meningen.',
      'Detta gäller t.ex. Java och Python.',
      'Sista meningen.',
    ],
  );
  assert.deepEqual(wrapText('Priset är 3.5 procent. Nästa mening.'), [
    'Priset är 3.5 procent.',
    'Nästa mening.',
  ]);
  assert.deepEqual(wrapText('Se www.example.se för mer. Kontakta oss.'), [
    'Se www.example.se för mer.',
    'Kontakta oss.',
  ]);
  assert.deepEqual(wrapText('Första raden. Andra raden.\n\nTredje raden.'), [
    'Första raden.',
    'Andra raden.',
    '',
    'Tredje raden.',
  ]);

  const longSentence = `Första meningen. ${'Ord '.repeat(30).trim()}.`;
  const rendered = wrapText(longSentence);
  assert.equal(rendered[0], 'Första meningen.');
  assert.ok(rendered.slice(1).every((line) => line.length <= 100));
});

test('preserves line breaks, caps blank lines at one and wraps long lines', () => {
  const longLine = Array.from(
    { length: 25 },
    (_, index) => `word${String(index).padStart(2, '0')}`,
  ).join(' ');
  const fulltext = `First line.\n\n\n${longLine}\nSecond short line.`;
  const content = result({
    results: [
      { ...result().results[0], fulltext },
      { ...result().results[1], snippet: 'Fallback brief.', fulltext: null },
    ],
  });
  const text = renderText(content, { explain: false });
  const allLines = text.split('\n');
  const start = allLines.indexOf('       text            First line.');
  assert.ok(start >= 0);
  const expectedWrapped = wrapText(longLine);
  assert.ok(expectedWrapped.length > 1);
  assert.deepEqual(allLines.slice(start, start + expectedWrapped.length + 5), [
    '       text            First line.',
    '',
    ...expectedWrapped.map((line) => `                       ${line}`),
    '                       Second short line.',
    '',
    '    2  title           Systemutvecklare',
  ]);
  for (const line of expectedWrapped) {
    assert.ok(line.length <= 100);
    assert.ok(`                       ${line}`.length <= 123);
  }
  assert.ok(text.includes('       text            Fallback brief.'));
  assert.ok(!text.includes('\n\n\n'));
  assert.deepEqual(wrapText('Första.\n\n\n\nAndra.\n\n'), ['Första.', '', 'Andra.']);
});

test('renders a list view with metadata and the same result block', () => {
  const listResult: ListResult = {
    sort: 'oldest',
    location: {
      kind: 'municipality',
      name: 'Göteborg',
      region: 'Västra Götalands län',
    },
    candidates: 2,
    limit: 10,
    offset: 0,
    results: result().results,
    includeExpired: true,
    dedupe: false,
    skills: [
      { input: 'Java', concept_id: 'java', label: 'Java, programmeringsspråk' },
    ],
  };
  const text = renderListText(listResult);
  assert.match(
    text,
    /^list     oldest first · location=Göteborg \(kommun\) · expired included · skills=Java, programmeringsspråk$/m,
  );
  assert.match(text, /2 candidates · 1–2 shown/);
  assert.match(text, /^    1  title           Backend-utvecklare$/m);
  assert.doesNotMatch(text, /hint/);
  assert.doesNotMatch(text, /0\.712/);

  const json = JSON.parse(renderListJson(listResult)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), ['query', 'candidates', 'results']);
  assert.deepEqual(json.query, {
    sort: 'oldest',
    location: {
      kind: 'municipality',
      name: 'Göteborg',
      region: 'Västra Götalands län',
    },
    live: false,
    deduped: false,
    skills: [
      { input: 'Java', concept_id: 'java', label: 'Java, programmeringsspråk' },
    ],
    limit: 10,
    offset: 0,
  });
  assert.equal(json.candidates, 2);
});

test('renders list qualifications in required, preferred, optional order without labels', () => {
  const listResult: ListResult = {
    sort: 'newest',
    location: null,
    candidates: 3,
    limit: 10,
    offset: 0,
    includeExpired: false,
    dedupe: true,
    skills: [],
    results: [
      {
        ...result().results[0],
        requirements: {
          required: ['3 års erfarenhet', 'TypeScript, programmeringsspråk'],
          preferred: ['Docker, container-plattform'],
          optional: ['React', 'Docker, container-plattform'],
        },
      },
      { ...result().results[1], requirements: { required: null, preferred: [], optional: [] } },
      {
        ...result().results[0],
        requirements: { required: [], preferred: [], optional: [] },
      },
    ],
  };
  const text = renderListText(listResult);
  assert.match(
    text,
    /       qualifications  3 års erfarenhet\n                       TypeScript, programmeringsspråk\n                       Docker, container-plattform\n                       React\n/,
  );
  assert.match(text, /       qualifications  unknown/);
  assert.match(text, /       qualifications  —/);
  assert.doesNotMatch(text, /       required /);
  assert.doesNotMatch(text, /       preferred /);
  assert.doesNotMatch(text, /       optional /);
});

test('prints the full document text in the list text field without truncation', () => {
  const words = Array.from(
    { length: 120 },
    (_, index) => `word${String(index).padStart(3, '0')}`,
  );
  const fulltext = words.join(' ');
  const listResult: ListResult = {
    sort: 'newest',
    location: null,
    candidates: 2,
    limit: 10,
    offset: 0,
    includeExpired: false,
    dedupe: true,
    skills: [],
    results: [
      { ...result().results[0], snippet: 'Short brief.', fulltext },
      { ...result().results[1], snippet: 'Fallback brief.', fulltext: null },
    ],
  };
  const text = renderListText(listResult);
  const textBlock = text.slice(text.indexOf('       text            '));
  const normalized = textBlock
    .split('\n')
    .map((line) => line.slice(23))
    .join(' ')
    .split(/\s+/)
    .filter((word) => word !== '');
  const firstAdEnd = normalized.indexOf('word119');
  assert.deepEqual(normalized.slice(0, firstAdEnd + 1), words);
  assert.ok(textBlock.includes('Fallback brief.'));
  assert.ok(!textBlock.includes('Short brief.'));

  const searchText = renderText(
    result({ results: [{ ...result().results[0], snippet: 'Short brief.', fulltext }] }),
    { explain: false },
  );
  assert.ok(searchText.includes('word119'));
  assert.ok(!searchText.includes('Short brief.'));
});

test('truncates snippets at a word boundary', () => {
  assert.equal(truncateSnippet('  a\n\n b  '), 'a b');
  assert.equal(truncateSnippet(null), null);
  const long = 'word '.repeat(100);
  const cut = truncateSnippet(long, 20);
  assert.ok(cut !== null && cut.endsWith('…'));
  assert.ok(cut !== null && cut.length <= 21);
  assert.ok(cut !== null && !cut.startsWith(' word'));

  const capped = truncateSnippet('x'.repeat(500));
  assert.equal(capped, `${'x'.repeat(400)}…`);
});
