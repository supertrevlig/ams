import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildTaxonomyIndex,
  type AssignmentResult,
  type ConceptInfo,
  type TermRow,
} from './assign.ts';
import {
  hasEnrichmentConflict,
  validateAssignment,
  type KnnScores,
} from './validate.ts';

function assignment(overrides: Partial<AssignmentResult> = {}): AssignmentResult {
  return {
    adId: 'ad-1',
    sourceConceptId: null,
    conceptId: 'A',
    method: 'source',
    confidence: 1,
    flags: [],
    ...overrides,
  };
}

function knn(top1: string, score1: number, top2: string | null, score2: number | null): KnnScores {
  return { top1, top2, score1, score2 };
}

test('flags low similarity on source assignments without overriding', () => {
  const result = validateAssignment(assignment({ method: 'source' }), 0.4, false, null);
  assert.equal(result.outcome, 'kept');
  assert.deepEqual(result.assignment.flags, ['low_similarity']);
  assert.equal(result.assignment.conceptId, 'A');
});

test('adds and clears enrichment conflict', () => {
  const flagged = validateAssignment(assignment({ method: 'source_remapped' }), 0.6, true, null);
  assert.deepEqual(flagged.assignment.flags, ['enrichment_conflict']);

  const clean = validateAssignment(assignment({ method: 'source_remapped' }), 0.6, false, null);
  assert.deepEqual(clean.assignment.flags, []);
});

test('assigns unresolved ads only with a high score and clear margin', () => {
  const assigned = validateAssignment(
    assignment({ conceptId: null, method: 'unresolved', confidence: null, flags: ['unresolved'] }),
    null,
    false,
    knn('B', 0.7, 'C', 0.6),
  );
  assert.equal(assigned.outcome, 'assigned');
  assert.equal(assigned.assignment.conceptId, 'B');
  assert.equal(assigned.assignment.method, 'embedding');
  assert.deepEqual(assigned.assignment.flags, []);

  const ambiguous = validateAssignment(
    assignment({ conceptId: null, method: 'unresolved', confidence: null, flags: ['unresolved'] }),
    null,
    false,
    knn('B', 0.7, 'C', 0.68),
  );
  assert.equal(ambiguous.outcome, 'unresolved');
  assert.deepEqual(ambiguous.assignment.flags, ['unresolved', 'embedding_ambiguous']);

  const low = validateAssignment(
    assignment({ conceptId: null, method: 'unresolved', confidence: null, flags: ['unresolved'] }),
    null,
    false,
    knn('B', 0.4, 'C', 0.2),
  );
  assert.equal(low.outcome, 'unresolved');
  assert.deepEqual(low.assignment.flags, ['unresolved']);
});

test('validates label assignments when the embedding agrees', () => {
  const validated = validateAssignment(
    assignment({ method: 'label', flags: ['label_unverified'] }),
    0.63,
    false,
    knn('A', 0.63, 'B', 0.55),
  );
  assert.equal(validated.outcome, 'validated');
  assert.deepEqual(validated.assignment.flags, []);

  const close = validateAssignment(
    assignment({ method: 'label', flags: ['label_unverified'] }),
    0.63,
    false,
    knn('A', 0.63, 'B', 0.62),
  );
  assert.equal(close.outcome, 'kept');
  assert.deepEqual(close.assignment.flags, ['label_unverified']);
});

test('overrides a weak label only with a strong, distant embedding winner', () => {
  const overridden = validateAssignment(
    assignment({ method: 'label', flags: ['label_unverified'] }),
    0.4,
    false,
    knn('B', 0.7, 'C', 0.6),
  );
  assert.equal(overridden.outcome, 'overridden');
  assert.equal(overridden.assignment.conceptId, 'B');
  assert.equal(overridden.assignment.method, 'embedding');
  assert.deepEqual(overridden.assignment.flags, []);

  const kept = validateAssignment(
    assignment({ method: 'label', flags: ['label_unverified'] }),
    0.55,
    false,
    knn('B', 0.7, 'C', 0.6),
  );
  assert.equal(kept.outcome, 'kept');
  assert.equal(kept.assignment.conceptId, 'A');
  assert.deepEqual(kept.assignment.flags, ['label_unverified']);
});

test('routes ambiguous labels through the embedding', () => {
  const overridden = validateAssignment(
    assignment({ method: 'label', flags: ['label_unverified', 'label_ambiguous'] }),
    0.5,
    false,
    knn('B', 0.55, 'C', 0.5),
  );
  assert.equal(overridden.outcome, 'overridden');
  assert.equal(overridden.assignment.conceptId, 'B');
  assert.equal(overridden.assignment.method, 'embedding');
  assert.deepEqual(overridden.assignment.flags, ['embedding_ambiguous']);

  const unresolved = validateAssignment(
    assignment({ method: 'label', flags: ['label_unverified', 'label_ambiguous'] }),
    0.4,
    false,
    knn('B', 0.4, 'C', 0.35),
  );
  assert.equal(unresolved.outcome, 'unresolved');
  assert.equal(unresolved.assignment.conceptId, null);
  assert.deepEqual(unresolved.assignment.flags, ['unresolved', 'label_ambiguous']);
});

test('does not override source assignments even with a strong winner elsewhere', () => {
  const result = validateAssignment(
    assignment({ method: 'source' }),
    0.4,
    false,
    knn('B', 0.8, 'C', 0.5),
  );
  assert.equal(result.outcome, 'kept');
  assert.equal(result.assignment.conceptId, 'A');
  assert.deepEqual(result.assignment.flags, ['low_similarity']);
});

function concept(conceptId: string, label: string, ssykLvl4: string): ConceptInfo {
  return {
    conceptId,
    preferredLabel: label,
    definition: null,
    deprecated: false,
    replacedBy: null,
    ssykLvl4,
    ssykLabel: null,
    iscoLvl4: null,
    iscoLabel: null,
    occupationField: null,
    occupationFieldId: null,
  };
}

const index = buildTaxonomyIndex(
  [
    concept('A', 'Systemutvecklare', '2512'),
    concept('B', 'Butiksmedarbetare', '5221'),
  ],
  [
    { conceptId: 'A', term: 'Systemutvecklare', kind: 'preferred' },
    { conceptId: 'B', term: 'Butiksmedarbetare', kind: 'preferred' },
  ] as TermRow[],
  [],
);

test('detects enrichment conflicts at SSYK level', () => {
  assert.equal(hasEnrichmentConflict(index, 'A', 'Butiksmedarbetare'), true);
  assert.equal(hasEnrichmentConflict(index, 'A', 'Systemutvecklare'), false);
  assert.equal(hasEnrichmentConflict(index, 'A', null), false);
  assert.equal(hasEnrichmentConflict(index, null, 'Butiksmedarbetare'), false);
  assert.equal(hasEnrichmentConflict(index, 'A', 'Okänt yrke'), false);
});
