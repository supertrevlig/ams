import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGazetteer,
  foldText,
  parseQuery,
  parseSearchArgs,
  resolveLocation,
  SearchUsageError,
} from './parse.ts';

const gazetteer = buildGazetteer({
  municipalities: [
    { name: 'Stockholm', region: 'Stockholms län' },
    { name: 'Göteborg', region: 'Västra Götalands län' },
    { name: 'Malmö', region: 'Skåne län' },
    { name: 'Uppsala', region: 'Uppsala län' },
  ],
  regions: [
    'Stockholms län',
    'Västra Götalands län',
    'Skåne län',
    'Uppsala län',
  ],
});

test('folds accents and lowercases for matching', () => {
  assert.equal(foldText('GÖTEBORG'), 'goteborg');
  assert.equal(foldText('Västra Götalands län'), 'vastra gotalands lan');
});

test('extracts a municipality and removes it from the query', () => {
  const parsed = parseQuery('utvecklare i Stockholm', gazetteer, null);
  assert.equal(parsed.semantic, 'utvecklare');
  assert.deepEqual(parsed.location, {
    kind: 'municipality',
    name: 'Stockholm',
    region: 'Stockholms län',
  });
});

test('extracts a region by its full name', () => {
  const parsed = parseQuery('jobb i Stockholms län', gazetteer, null);
  assert.equal(parsed.semantic, 'jobb');
  assert.equal(parsed.location?.kind, 'region');
  assert.equal(parsed.location?.name, 'Stockholms län');
});

test('accepts English and abbreviated municipality names', () => {
  const gothenburg = parseQuery('developer jobs in Gothenburg', gazetteer, null);
  assert.equal(gothenburg.semantic, 'developer jobs');
  assert.equal(gothenburg.location?.name, 'Göteborg');

  const stockholm = parseQuery('utvecklare Sthlm', gazetteer, null);
  assert.equal(stockholm.semantic, 'utvecklare');
  assert.equal(stockholm.location?.name, 'Stockholm');
});

test('accepts a region without the län suffix', () => {
  const parsed = parseQuery('utvecklare på Skåne', gazetteer, null);
  assert.equal(parsed.semantic, 'utvecklare');
  assert.equal(parsed.location?.kind, 'region');
  assert.equal(parsed.location?.name, 'Skåne län');
});

test('keeps Uppsala a municipality when the län suffix is absent', () => {
  const city = parseQuery('jobb i Uppsala', gazetteer, null);
  assert.equal(city.location?.kind, 'municipality');

  const region = parseQuery('jobb i Uppsala län', gazetteer, null);
  assert.equal(region.location?.kind, 'region');
  assert.equal(region.location?.name, 'Uppsala län');
});

test('a flag overrides the parsed location and still strips text matches', () => {
  const parsed = parseQuery('utvecklare i Stockholm', gazetteer, {
    kind: 'region',
    name: 'Skåne län',
  });
  assert.equal(parsed.semantic, 'utvecklare');
  assert.equal(parsed.location?.name, 'Skåne län');
  assert.deepEqual(
    parsed.textLocations.map((entry) => entry.name),
    ['Stockholm'],
  );
});

test('a location-only query has no semantic text', () => {
  const parsed = parseQuery('Stockholm', gazetteer, null);
  assert.equal(parsed.semantic, '');
  assert.equal(parsed.location?.name, 'Stockholm');
});

test('uses the first of several locations and removes all of them', () => {
  const parsed = parseQuery('utvecklare i Stockholm eller Göteborg', gazetteer, null);
  assert.equal(parsed.semantic, 'utvecklare');
  assert.equal(parsed.location?.name, 'Stockholm');
  assert.deepEqual(
    parsed.textLocations.map((entry) => entry.name),
    ['Stockholm', 'Göteborg'],
  );
});

test('rejects unknown locations with a suggestion', () => {
  assert.throws(
    () => resolveLocation(gazetteer, 'Stockholmen', 'auto'),
    (error: unknown) =>
      error instanceof SearchUsageError && /try: Stockholm/.test(error.message),
  );
  assert.throws(() => resolveLocation(gazetteer, 'Atlantis', 'auto'), SearchUsageError);
});

test('rejects a location used with the wrong flag', () => {
  assert.throws(
    () => resolveLocation(gazetteer, 'Skåne län', 'municipality'),
    /is a region; use --region/,
  );
  assert.throws(
    () => resolveLocation(gazetteer, 'Stockholm', 'region'),
    /is a municipality; use --municipality/,
  );
});

test('parses search flags', () => {
  const args = parseSearchArgs([
    'utvecklare',
    '--limit',
    '5',
    '--offset',
    '10',
    '--json',
    '--explain',
    '--include-expired',
    '--include-unknown-location',
    '--no-dedupe',
    '--min-score',
    '0.4',
    '--skill',
    'Java',
    '--skill',
    'Python',
    '--entry-level',
    '--max-experience',
    '2',
    '--include-unknown-requirements',
  ]);
  assert.equal(args.help, false);
  if (args.help) {
    return;
  }
  assert.equal(args.options.limit, 5);
  assert.equal(args.options.offset, 10);
  assert.equal(args.options.json, true);
  assert.equal(args.options.explain, true);
  assert.equal(args.options.includeExpired, true);
  assert.equal(args.options.includeUnknownLocation, true);
  assert.equal(args.options.dedupe, false);
  assert.equal(args.options.minScore, 0.4);
  assert.deepEqual(args.options.skills, ['Java', 'Python']);
  assert.equal(args.options.entryLevel, true);
  assert.equal(args.options.maxExperience, 2);
  assert.equal(args.options.includeUnknownRequirements, true);
});

test('parses --urls', () => {
  const args = parseSearchArgs(['utvecklare', '--urls']);
  assert.equal(args.help, false);
  if (args.help) {
    return;
  }
  assert.equal(args.options.urls, true);
});

test('rejects bad search input', () => {
  assert.throws(() => parseSearchArgs([]), /expected exactly one query/);
  assert.throws(() => parseSearchArgs(['a', 'b']), /expected exactly one query/);
  assert.throws(() => parseSearchArgs(['   ']), /query is empty/);
  assert.throws(() => parseSearchArgs(['a', '--limit', '0']), /invalid --limit/);
  assert.throws(() => parseSearchArgs(['a', '--offset=-1']), /invalid --offset/);
  assert.throws(() => parseSearchArgs(['a', '--offset', '1.5']), /invalid --offset/);
  assert.throws(() => parseSearchArgs(['a', '--offset', 'abc']), /invalid --offset/);
  assert.throws(() => parseSearchArgs(['a', '--min-score', '1.5']), /invalid --min-score/);
  assert.throws(() => parseSearchArgs(['a', '--skill', '  ']), /--skill name is empty/);
  assert.throws(
    () => parseSearchArgs(['a', '--max-experience=-1']),
    /invalid --max-experience/,
  );
  assert.throws(
    () => parseSearchArgs(['a', '--include-unknown-requirements']),
    /requires --entry-level or --max-experience/,
  );
  assert.throws(
    () => parseSearchArgs(['a', '--urls', '--json']),
    /--urls cannot be combined with --json/,
  );
  assert.throws(
    () => parseSearchArgs(['a', '--urls', '--explain']),
    /--urls cannot be combined with --explain/,
  );
  assert.throws(
    () =>
      parseSearchArgs([
        'a',
        '--location',
        'Stockholm',
        '--region',
        'Skåne län',
      ]),
    /only one of/,
  );
});

test('help is a distinct result', () => {
  assert.deepEqual(parseSearchArgs(['--help']), { help: true });
  assert.deepEqual(parseSearchArgs(['-h']), { help: true });
});
