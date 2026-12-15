import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assignAd,
  buildTaxonomyIndex,
  matchText,
  resolveSource,
  type ConceptInfo,
  type RelationRow,
  type TermRow,
} from './assign.ts';

function concept(
  conceptId: string,
  preferredLabel: string,
  extra: Partial<ConceptInfo> = {},
): ConceptInfo {
  return {
    conceptId,
    preferredLabel,
    definition: null,
    deprecated: false,
    replacedBy: null,
    ssykLvl4: '0000',
    ssykLabel: null,
    iscoLvl4: null,
    iscoLabel: null,
    occupationField: null,
    occupationFieldId: null,
    ...extra,
  };
}

const concepts: ConceptInfo[] = [
  concept('A', 'Systemutvecklare', { ssykLvl4: '2512' }),
  concept('B', 'Butiksmedarbetare', { ssykLvl4: '5221' }),
  concept('C', 'Undersköterska, hemtjänst och äldreboende', { ssykLvl4: '5322' }),
  concept('G', 'Sjuksköterska, grundutbildad', { ssykLvl4: '2221' }),
  concept('H', 'Kock', { ssykLvl4: '5120' }),
  concept('I', 'Säljare', { ssykLvl4: '5223' }),
  concept('J', 'Manager/Agent inom kultur och underhållning', { ssykLvl4: '3435' }),
  concept('K', 'Account manager/AM', { ssykLvl4: '2431' }),
  concept('L', 'Driftchef, data', { ssykLvl4: '1330' }),
  concept('D', 'Systemutvecklare/Programmerare', { deprecated: true, replacedBy: 'A' }),
  concept('E', 'Programmerare', { deprecated: true }),
  concept('F', 'Tekniker', { deprecated: true }),
];

const terms: TermRow[] = [
  { conceptId: 'A', term: 'Systemutvecklare', kind: 'preferred' },
  { conceptId: 'A', term: 'Utvecklare', kind: 'alternative' },
  { conceptId: 'A', term: 'Software Engineer', kind: 'job_title' },
  { conceptId: 'B', term: 'Butiksmedarbetare', kind: 'preferred' },
  { conceptId: 'B', term: 'Butikssäljare, dagligvaror', kind: 'alternative' },
  { conceptId: 'B', term: 'Säljare', kind: 'alternative' },
  { conceptId: 'C', term: 'Undersköterska, hemtjänst och äldreboende', kind: 'preferred' },
  { conceptId: 'G', term: 'Sjuksköterska, grundutbildad', kind: 'preferred' },
  { conceptId: 'H', term: 'Kock', kind: 'preferred' },
  { conceptId: 'I', term: 'Säljare', kind: 'preferred' },
  { conceptId: 'J', term: 'Manager', kind: 'job_title' },
  { conceptId: 'K', term: 'Account manager', kind: 'job_title' },
  { conceptId: 'L', term: 'Driftchef, data', kind: 'preferred' },
];

const relations: RelationRow[] = [
  { fromId: 'E', relation: 'substituted_by', toId: 'A' },
  { fromId: 'F', relation: 'substituted_by', toId: 'A' },
  { fromId: 'F', relation: 'substituted_by', toId: 'B' },
];

const index = buildTaxonomyIndex(concepts, terms, relations);

test('resolves active, replaced, substituted and ambiguous source concepts', () => {
  assert.deepEqual(resolveSource(index, 'A'), {
    status: 'active',
    conceptId: 'A',
    flags: [],
  });
  assert.deepEqual(resolveSource(index, 'D'), {
    status: 'remapped',
    conceptId: 'A',
    flags: ['deprecated_remapped'],
  });
  assert.deepEqual(resolveSource(index, 'E'), {
    status: 'remapped',
    conceptId: 'A',
    flags: ['deprecated_remapped'],
  });
  assert.deepEqual(resolveSource(index, 'F'), {
    status: 'kept_deprecated',
    conceptId: 'F',
    flags: ['ambiguous_replacement'],
  });
  assert.deepEqual(resolveSource(index, 'missing'), {
    status: 'unknown',
    flags: ['unknown_source'],
  });
});

test('matches exact labels, variants, containment and typos', () => {
  const exact = matchText(index, 'Systemutvecklare');
  assert.ok(exact !== null);
  assert.equal(exact.conceptId, 'A');
  assert.equal(exact.confidence, 1);

  const containment = matchText(index, 'Senior Systemutvecklare sökes');
  assert.ok(containment !== null);
  assert.equal(containment.conceptId, 'A');
  assert.ok(containment.confidence >= 0.9);

  const variant = matchText(index, 'Butikssäljare, dagligvaror');
  assert.ok(variant !== null);
  assert.equal(variant.conceptId, 'B');

  const typo = matchText(index, 'Systemutveklare');
  assert.ok(typo !== null);
  assert.equal(typo.conceptId, 'A');
  assert.ok(typo.confidence > 0.7);

  assert.equal(matchText(index, 'Okänt yrke'), null);
  assert.equal(matchText(index, null), null);
});

test('does not contain single-word job titles into unrelated headlines', () => {
  assert.equal(matchText(index, 'Installation Manager - EIT'), null);

  const accountManager = matchText(index, 'Junior Account Manager - Nordics');
  assert.ok(accountManager !== null);
  assert.equal(accountManager.conceptId, 'K');
});

test('does not index comma qualifiers as standalone titles', () => {
  assert.equal(
    matchText(index, 'Junior analytisk ingenjör elektro/ data/ mekatronik'),
    null,
  );

  const nurse = matchText(index, 'Leg. Sjuksköterska | Skövde 2027');
  assert.ok(nurse !== null);
  assert.equal(nurse.conceptId, 'G');

  const whole = matchText(index, 'Driftchef, data');
  assert.ok(whole !== null);
  assert.equal(whole.conceptId, 'L');
});

test('flags ambiguous label matches', () => {
  const ambiguous = matchText(index, 'Säljare');
  assert.ok(ambiguous !== null);
  assert.deepEqual(ambiguous.flags, ['label_ambiguous']);
});

test('assigns from source, remaps deprecated and falls back to labels', () => {
  const base = {
    headline: null,
    briefDescription: null,
    sourceName: null,
    text: null,
    sourceHash: 'h',
  };

  const active = assignAd(index, { ...base, adId: '1', sourceConceptId: 'A' });
  assert.equal(active.method, 'source');
  assert.equal(active.conceptId, 'A');
  assert.equal(active.confidence, 1);

  const remapped = assignAd(index, { ...base, adId: '2', sourceConceptId: 'D' });
  assert.equal(remapped.method, 'source_remapped');
  assert.equal(remapped.conceptId, 'A');
  assert.deepEqual(remapped.flags, ['deprecated_remapped']);

  const ambiguous = assignAd(index, { ...base, adId: '3', sourceConceptId: 'F' });
  assert.equal(ambiguous.method, 'source');
  assert.equal(ambiguous.conceptId, 'F');
  assert.equal(ambiguous.confidence, 0.5);
  assert.deepEqual(ambiguous.flags, ['ambiguous_replacement']);

  const unknownToLabel = assignAd(index, {
    ...base,
    adId: '4',
    sourceConceptId: 'missing',
    headline: 'Systemutvecklare',
  });
  assert.equal(unknownToLabel.method, 'label');
  assert.equal(unknownToLabel.conceptId, 'A');
  assert.ok(unknownToLabel.flags.includes('unknown_source'));
  assert.ok(unknownToLabel.flags.includes('label_unverified'));

  const nameOnly = assignAd(index, {
    ...base,
    adId: '5',
    sourceConceptId: null,
    sourceName: 'Butiksmedarbetare',
  });
  assert.equal(nameOnly.method, 'label');
  assert.equal(nameOnly.conceptId, 'B');

  const unresolved = assignAd(index, {
    ...base,
    adId: '6',
    sourceConceptId: null,
    headline: 'Okänt yrke',
  });
  assert.equal(unresolved.method, 'unresolved');
  assert.equal(unresolved.conceptId, null);
  assert.deepEqual(unresolved.flags, ['unresolved', 'no_source_concept']);
});
