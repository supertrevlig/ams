import { matchText, type AssignmentResult, type TaxonomyIndex } from './assign.ts';

export const LOW_SIMILARITY = 0.45;
export const HIGH_SIMILARITY = 0.65;
export const VALIDATE_SIMILARITY = 0.62;
export const MARGIN = 0.04;
export const AMBIGUOUS_MIN = 0.5;

export interface KnnScores {
  top1: string;
  top2: string | null;
  score1: number;
  score2: number | null;
}

export type ValidationOutcome = 'validated' | 'overridden' | 'assigned' | 'kept' | 'unresolved';

// Flags recomputed on every validation pass.
const CLEARED_FLAGS = new Set([
  'low_similarity',
  'enrichment_conflict',
  'label_unverified',
  'embedding_ambiguous',
]);

function unique(flags: readonly string[]): string[] {
  return [...new Set(flags)];
}

function marginOf(knn: KnnScores): number {
  return knn.score2 === null ? 1 : knn.score1 - knn.score2;
}

/**
 * Recomputes validation flags and, for provisional assignments only, allows a
 * confident embedding winner to override or fill the concept.
 *
 * Source assignments are never overridden; they are flagged for review.
 */
export function validateAssignment(
  assignment: AssignmentResult,
  similarity: number | null,
  enrichmentConflict: boolean,
  knn: KnnScores | null,
): { assignment: AssignmentResult; outcome: ValidationOutcome } {
  const flags = assignment.flags.filter((flag) => !CLEARED_FLAGS.has(flag));
  if (
    assignment.conceptId !== null &&
    similarity !== null &&
    similarity < LOW_SIMILARITY
  ) {
    flags.push('low_similarity');
  }
  if (enrichmentConflict) {
    flags.push('enrichment_conflict');
  }

  const provisional =
    assignment.method === 'label' || assignment.flags.includes('ambiguous_replacement');
  const margin = knn === null ? 0 : marginOf(knn);

  // The lexicon matcher's ambiguous labels are wrong far more often than the
  // embedding's top-1. Route them through the embedding instead of keeping the
  // label.
  if (assignment.method === 'label' && assignment.flags.includes('label_ambiguous')) {
    if (knn !== null && knn.score1 >= AMBIGUOUS_MIN) {
      return {
        assignment: {
          ...assignment,
          conceptId: knn.top1,
          method: 'embedding',
          confidence: Number(knn.score1.toFixed(4)),
          flags: ['embedding_ambiguous'],
        },
        outcome: 'overridden',
      };
    }
    return {
      assignment: {
        ...assignment,
        conceptId: null,
        method: 'unresolved',
        confidence: null,
        flags: ['unresolved', 'label_ambiguous'],
      },
      outcome: 'unresolved',
    };
  }

  if (provisional) {
    if (
      knn !== null &&
      knn.top1 === assignment.conceptId &&
      knn.score1 >= VALIDATE_SIMILARITY &&
      margin >= MARGIN
    ) {
      return {
        assignment: { ...assignment, flags: unique(flags) },
        outcome: 'validated',
      };
    }
    if (
      knn !== null &&
      knn.top1 !== assignment.conceptId &&
      knn.score1 >= HIGH_SIMILARITY &&
      margin >= MARGIN &&
      (similarity === null || similarity < LOW_SIMILARITY)
    ) {
      return {
        assignment: {
          ...assignment,
          conceptId: knn.top1,
          method: 'embedding',
          confidence: Number(knn.score1.toFixed(4)),
          flags: [],
        },
        outcome: 'overridden',
      };
    }
    if (assignment.method === 'label') {
      flags.push('label_unverified');
    }
    return {
      assignment: { ...assignment, flags: unique(flags) },
      outcome: 'kept',
    };
  }

  if (assignment.method === 'unresolved') {
    if (knn !== null && knn.score1 >= HIGH_SIMILARITY && margin >= MARGIN) {
      return {
        assignment: {
          ...assignment,
          conceptId: knn.top1,
          method: 'embedding',
          confidence: Number(knn.score1.toFixed(4)),
          flags: [],
        },
        outcome: 'assigned',
      };
    }
    const unresolvedFlags = unique([...flags, 'unresolved']);
    if (knn !== null && knn.score1 >= LOW_SIMILARITY) {
      unresolvedFlags.push('embedding_ambiguous');
    }
    return {
      assignment: { ...assignment, flags: unique(unresolvedFlags) },
      outcome: 'unresolved',
    };
  }

  return {
    assignment: { ...assignment, flags: unique(flags) },
    outcome: 'kept',
  };
}

/**
 * True when the enrichment top-1 label maps to a different SSYK-4 than the
 * assigned concept. Label-only differences at the same SSYK are ignored.
 */
export function hasEnrichmentConflict(
  index: TaxonomyIndex,
  conceptId: string | null,
  enrichmentLabel: string | null,
): boolean {
  if (conceptId === null || enrichmentLabel === null) {
    return false;
  }
  const assigned = index.concepts.get(conceptId);
  if (assigned === undefined) {
    return false;
  }
  const match = matchText(index, enrichmentLabel);
  if (match === null) {
    return false;
  }
  const mapped = index.concepts.get(match.conceptId);
  if (mapped === undefined) {
    return false;
  }
  // SSYK-4 splits synonyms (5221/5222, 5321/5323). Compare the occupation
  // field first and fall back to the SSYK major group.
  if (assigned.occupationField !== null && mapped.occupationField !== null) {
    return assigned.occupationField !== mapped.occupationField;
  }
  if (assigned.ssykLvl4 !== null && mapped.ssykLvl4 !== null) {
    return assigned.ssykLvl4[0] !== mapped.ssykLvl4[0];
  }
  return false;
}
