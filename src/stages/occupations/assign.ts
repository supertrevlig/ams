import { normalizeLabel } from './normalize.ts';

export type TermKind = 'preferred' | 'alternative' | 'job_title' | 'keyword';
export type RelationKind = 'substituted_by' | 'related';
export type AssignmentMethod = 'source' | 'source_remapped' | 'label' | 'embedding' | 'unresolved';

export interface ConceptInfo {
  conceptId: string;
  preferredLabel: string;
  definition: string | null;
  deprecated: boolean;
  replacedBy: string | null;
  ssykLvl4: string | null;
  ssykLabel: string | null;
  iscoLvl4: string | null;
  iscoLabel: string | null;
  occupationField: string | null;
  occupationFieldId: string | null;
}

export interface TermRow {
  conceptId: string;
  term: string;
  kind: TermKind;
}

export interface RelationRow {
  fromId: string;
  relation: RelationKind;
  toId: string;
}

export interface IndexTerm {
  conceptId: string;
  term: string;
  normalized: string;
  kind: TermKind;
}

export interface TaxonomyIndex {
  concepts: Map<string, ConceptInfo>;
  substitutions: Map<string, string[]>;
  exact: Map<string, IndexTerm[]>;
  byFirstToken: Map<string, IndexTerm[]>;
  fuzzy: IndexTerm[];
}

export interface AdInput {
  adId: string;
  headline: string | null;
  briefDescription: string | null;
  sourceConceptId: string | null;
  sourceName: string | null;
  text: string | null;
  sourceHash: string;
}

export interface AssignmentResult {
  adId: string;
  sourceConceptId: string | null;
  conceptId: string | null;
  method: AssignmentMethod;
  confidence: number | null;
  flags: string[];
}

export interface TextMatch {
  conceptId: string;
  confidence: number;
  kind: TermKind;
  flags: string[];
}

const KIND_SCORE: Record<TermKind, number> = {
  preferred: 1.0,
  alternative: 0.98,
  job_title: 0.9,
  keyword: 0.7,
};

const KIND_RANK: Record<TermKind, number> = {
  preferred: 4,
  alternative: 3,
  job_title: 2,
  keyword: 1,
};

function firstToken(normalized: string): string {
  return normalized.split(' ')[0] ?? normalized;
}

function variantsOf(term: string, kind: TermKind, conceptId: string): IndexTerm[] {
  const values = new Set<string>();
  const add = (value: string): void => {
    const normalized = normalizeLabel(value);
    if (normalized.length >= 3) {
      values.add(normalized);
    }
  };

  add(term);
  // Slash separates alternative titles ("Systemutvecklare/Programmerare").
  // A comma or "och" usually starts a qualifier ("Driftchef, data"), so only
  // the head of each slash part is a standalone title.
  for (const part of term.split('/')) {
    const head = part.split(/[,;]|\soch\s/i)[0] ?? part;
    add(head);
  }

  return [...values].map((normalized) => ({
    conceptId,
    term,
    normalized,
    kind,
  }));
}

export function buildTaxonomyIndex(
  concepts: readonly ConceptInfo[],
  terms: readonly TermRow[],
  relations: readonly RelationRow[],
): TaxonomyIndex {
  const conceptMap = new Map(concepts.map((concept) => [concept.conceptId, concept]));
  const substitutions = new Map<string, string[]>();
  for (const relation of relations) {
    if (relation.relation !== 'substituted_by') {
      continue;
    }
    const list = substitutions.get(relation.fromId) ?? [];
    list.push(relation.toId);
    substitutions.set(relation.fromId, list);
  }

  const exact = new Map<string, IndexTerm[]>();
  const byFirstToken = new Map<string, IndexTerm[]>();
  const fuzzy: IndexTerm[] = [];
  const seen = new Set<string>();

  for (const term of terms) {
    const concept = conceptMap.get(term.conceptId);
    if (concept === undefined || concept.deprecated) {
      continue;
    }
    for (const variant of variantsOf(term.term, term.kind, term.conceptId)) {
      const key = `${variant.conceptId}\u0000${variant.kind}\u0000${variant.normalized}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      const exactList = exact.get(variant.normalized) ?? [];
      exactList.push(variant);
      exact.set(variant.normalized, exactList);

      if (variant.normalized.length >= 4) {
        const token = firstToken(variant.normalized);
        const tokenList = byFirstToken.get(token) ?? [];
        tokenList.push(variant);
        byFirstToken.set(token, tokenList);
      }
      if (
        (variant.kind === 'preferred' || variant.kind === 'alternative') &&
        variant.normalized.length >= 6 &&
        !variant.normalized.includes(' ')
      ) {
        fuzzy.push(variant);
      }
    }
  }

  return { concepts: conceptMap, substitutions, exact, byFirstToken, fuzzy };
}

interface Candidate {
  conceptId: string;
  confidence: number;
  kind: TermKind;
}

function addCandidate(
  candidates: Map<string, Candidate>,
  entry: IndexTerm,
  score: number,
): void {
  const current = candidates.get(entry.conceptId);
  if (current === undefined || score > current.confidence) {
    candidates.set(entry.conceptId, {
      conceptId: entry.conceptId,
      confidence: score,
      kind: entry.kind,
    });
  }
}

function bigramCounts(value: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index + 1 < value.length; index++) {
    const bigram = value.slice(index, index + 2);
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  return counts;
}

function dice(left: string, right: string): number {
  if (left === right) {
    return 1;
  }
  if (left.length < 2 || right.length < 2) {
    return 0;
  }
  const a = bigramCounts(left);
  const b = bigramCounts(right);
  let intersection = 0;
  let totalA = 0;
  let totalB = 0;
  for (const count of a.values()) {
    totalA += count;
  }
  for (const [bigram, count] of b) {
    totalB += count;
    intersection += Math.min(count, a.get(bigram) ?? 0);
  }
  return totalA + totalB === 0 ? 0 : (2 * intersection) / (totalA + totalB);
}

function pickBest(candidates: Map<string, Candidate>): TextMatch | null {
  if (candidates.size === 0) {
    return null;
  }
  const sorted = [...candidates.values()].sort((left, right) => {
    if (right.confidence !== left.confidence) {
      return right.confidence - left.confidence;
    }
    if (KIND_RANK[right.kind] !== KIND_RANK[left.kind]) {
      return KIND_RANK[right.kind] - KIND_RANK[left.kind];
    }
    return left.conceptId.localeCompare(right.conceptId);
  });
  const top = sorted[0];
  const flags: string[] = [];
  if (sorted.length > 1 && top.confidence - sorted[1].confidence <= 0.05) {
    flags.push('label_ambiguous');
  }
  return {
    conceptId: top.conceptId,
    confidence: Number(top.confidence.toFixed(4)),
    kind: top.kind,
    flags,
  };
}

/**
 * Matches free text (headline, occupation name, first part of the ad) against
 * active taxonomy terms. Exact match first, then whole-phrase containment,
 * then bigram fuzzy matching on single long tokens.
 */
export function matchText(index: TaxonomyIndex, value: string | null): TextMatch | null {
  if (value === null) {
    return null;
  }
  const normalized = normalizeLabel(value);
  if (normalized === '') {
    return null;
  }
  const padded = ` ${normalized} `;
  const tokens = normalized.split(' ').filter((token) => token.length >= 3);
  const candidates = new Map<string, Candidate>();
  const used = new Set<string>();

  const consider = (entries: readonly IndexTerm[] | undefined, penalty: number): void => {
    for (const entry of entries ?? []) {
      const key = `${entry.conceptId}\u0000${entry.kind}\u0000${entry.normalized}`;
      if (used.has(key)) {
        continue;
      }
      used.add(key);
      const minimum = entry.kind === 'preferred' || entry.kind === 'alternative' ? 4 : 6;
      if (entry.normalized.length < minimum) {
        continue;
      }
      addCandidate(candidates, entry, KIND_SCORE[entry.kind] - penalty);
    }
  };

  // Whole-phrase matches for job titles and keywords are only trusted when the
  // term has several words. Single words ("manager", "assistent", "student")
  // otherwise pull any headline into an unrelated occupation.
  const containmentEligible = (entry: IndexTerm): boolean => {
    if (entry.kind === 'preferred' || entry.kind === 'alternative') {
      return true;
    }
    return entry.normalized.includes(' ') && entry.normalized.length >= 6;
  };

  consider(index.exact.get(normalized), 0);
  for (const token of tokens) {
    // A single token equal to a job title ("manager", "assistent") is not
    // enough; only official occupation labels may match token-wise.
    const tokenEntries = (index.exact.get(token) ?? []).filter(
      (entry) => entry.kind === 'preferred' || entry.kind === 'alternative',
    );
    consider(tokenEntries, 0);
    const entries = index.byFirstToken.get(token) ?? [];
    for (const entry of entries) {
      if (!containmentEligible(entry)) {
        continue;
      }
      if (padded.includes(` ${entry.normalized} `)) {
        const key = `${entry.conceptId}\u0000${entry.kind}\u0000${entry.normalized}`;
        if (!used.has(key)) {
          used.add(key);
          const penalty =
            entry.kind === 'preferred' || entry.kind === 'alternative' ? 0.05 : 0.15;
          addCandidate(candidates, entry, KIND_SCORE[entry.kind] - penalty);
        }
      }
    }
  }

  if (candidates.size === 0) {
    for (const token of tokens) {
      if (token.length < 6) {
        continue;
      }
      for (const entry of index.fuzzy) {
        if (entry.normalized[0] !== token[0]) {
          continue;
        }
        if (Math.abs(entry.normalized.length - token.length) > 2) {
          continue;
        }
        const score = dice(token, entry.normalized);
        if (score >= 0.86) {
          addCandidate(candidates, entry, score * 0.9);
        }
      }
    }
  }

  return pickBest(candidates);
}

export type SourceResolution =
  | { status: 'active'; conceptId: string; flags: string[] }
  | { status: 'remapped'; conceptId: string; flags: string[] }
  | { status: 'kept_deprecated'; conceptId: string; flags: string[] }
  | { status: 'unknown'; flags: string[] };

/**
 * Resolves a source concept to an active one. Follows `replaced_by` first,
 * then a single `substituted_by`. An ambiguous substitution keeps the
 * deprecated concept and flags it rather than guessing.
 */
export function resolveSource(index: TaxonomyIndex, conceptId: string): SourceResolution {
  let current = conceptId;
  const visited = new Set<string>();

  for (let step = 0; step < 5; step++) {
    if (visited.has(current)) {
      break;
    }
    visited.add(current);
    const concept = index.concepts.get(current);
    if (concept === undefined) {
      return { status: 'unknown', flags: ['unknown_source'] };
    }
    if (!concept.deprecated) {
      return step === 0
        ? { status: 'active', conceptId: current, flags: [] }
        : { status: 'remapped', conceptId: current, flags: ['deprecated_remapped'] };
    }
    if (concept.replacedBy !== null && index.concepts.has(concept.replacedBy)) {
      current = concept.replacedBy;
      continue;
    }
    const substitutions = (index.substitutions.get(current) ?? []).filter((id) =>
      index.concepts.has(id),
    );
    if (substitutions.length === 1) {
      current = substitutions[0];
      continue;
    }
    return { status: 'kept_deprecated', conceptId: current, flags: ['ambiguous_replacement'] };
  }

  return { status: 'kept_deprecated', conceptId: current, flags: ['ambiguous_replacement'] };
}

/**
 * Assigns an occupation to an ad:
 * source concept -> source name -> headline -> document text -> unresolved.
 */
export function assignAd(index: TaxonomyIndex, ad: AdInput): AssignmentResult {
  const base: AssignmentResult = {
    adId: ad.adId,
    sourceConceptId: ad.sourceConceptId,
    conceptId: null,
    method: 'unresolved',
    confidence: null,
    flags: [],
  };

  if (ad.sourceConceptId !== null) {
    const resolved = resolveSource(index, ad.sourceConceptId);
    if (resolved.status === 'active' || resolved.status === 'remapped') {
      return {
        ...base,
        conceptId: resolved.conceptId,
        method: resolved.status === 'active' ? 'source' : 'source_remapped',
        confidence: resolved.status === 'active' ? 1 : 0.9,
        flags: resolved.flags,
      };
    }
    if (resolved.status === 'kept_deprecated') {
      return {
        ...base,
        conceptId: resolved.conceptId,
        method: 'source',
        confidence: 0.5,
        flags: resolved.flags,
      };
    }
    base.flags.push('unknown_source');
  }

  const inputs: Array<{ value: string | null; penalty: number }> = [
    { value: ad.sourceName, penalty: 0 },
    { value: ad.headline, penalty: 0.02 },
    { value: ad.text, penalty: 0.04 },
  ];
  let best: { match: TextMatch; score: number } | null = null;
  for (const input of inputs) {
    const match = matchText(index, input.value);
    if (match === null) {
      continue;
    }
    const score = match.confidence - input.penalty;
    if (best === null || score > best.score) {
      best = { match, score };
    }
  }

  if (best !== null) {
    return {
      ...base,
      conceptId: best.match.conceptId,
      method: 'label',
      confidence: Number(best.score.toFixed(4)),
      flags: [...base.flags, ...best.match.flags, 'label_unverified'],
    };
  }

  const flags = [...base.flags, 'unresolved'];
  if (ad.sourceConceptId === null) {
    flags.push('no_source_concept');
  }
  return { ...base, flags };
}
