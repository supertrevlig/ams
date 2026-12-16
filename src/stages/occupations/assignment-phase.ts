import { assignAd, type AssignmentResult, type TaxonomyIndex } from './assign.ts';

export interface AssignmentCandidate {
  id: string;
  revision: string;
  headline: string | null;
  briefDescription: string | null;
  sourceConceptId: string | null;
  sourceName: string | null;
  hasAssignment: boolean;
}

// Selection and assignment are read-only. The caller persists complete batches
// before advancing to concept vectors, ad vectors and validation.
export async function assignCandidates(
  candidates: readonly AssignmentCandidate[],
  index: TaxonomyIndex,
  loadTexts: (ids: readonly string[]) => Promise<Map<string, string>>,
): Promise<AssignmentResult[]> {
  const results: AssignmentResult[] = [];
  const textNeeded: AssignmentCandidate[] = [];
  for (const candidate of candidates) {
    const result = assignAd(index, {
      adId: candidate.id,
      headline: candidate.headline,
      briefDescription: candidate.briefDescription,
      sourceConceptId: candidate.sourceConceptId,
      sourceName: candidate.sourceName,
      text: null,
      sourceHash: candidate.revision,
    });
    results.push(result);
    if (result.method === 'unresolved') {
      textNeeded.push(candidate);
    }
  }

  if (textNeeded.length > 0) {
    const texts = await loadTexts(textNeeded.map((candidate) => candidate.id));
    const resultIndex = new Map(results.map((result, position) => [result.adId, position]));
    for (const candidate of textNeeded) {
      const text = texts.get(candidate.id);
      if (text === undefined) {
        continue;
      }
      const position = resultIndex.get(candidate.id);
      if (position !== undefined) {
        results[position] = assignAd(index, {
          adId: candidate.id,
          headline: candidate.headline,
          briefDescription: candidate.briefDescription,
          sourceConceptId: candidate.sourceConceptId,
          sourceName: candidate.sourceName,
          text,
          sourceHash: candidate.revision,
        });
      }
    }
  }
  return results;
}
