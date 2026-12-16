import { extractRequirements, type RequirementExtraction } from './requirements.ts';
import { extractSkills, type SkillIndex, type SkillMatch } from './skills.ts';

export interface ExtractionCandidate {
  id: string;
  headline: string | null;
  briefDescription: string | null;
  documentText: string | null;
  enrichment: unknown;
  needsRequirements: boolean;
  needsSkills: boolean;
}

export function extractBatch<T extends ExtractionCandidate>(
  candidates: readonly T[],
  index: SkillIndex,
): {
  requirements: { candidate: T; extraction: RequirementExtraction }[];
  skills: { candidate: T; match: SkillMatch }[];
  skillStates: T[];
  entryLevel: number;
} {
  const requirements: { candidate: T; extraction: RequirementExtraction }[] = [];
  const skills: { candidate: T; match: SkillMatch }[] = [];
  const skillStates: T[] = [];
  let entryLevel = 0;

  for (const candidate of candidates) {
    const input = {
      headline: candidate.headline,
      briefDescription: candidate.briefDescription,
      documentText: candidate.documentText,
    };
    if (candidate.needsRequirements) {
      const extraction = extractRequirements(input);
      requirements.push({ candidate, extraction });
      if (extraction.entryLevel) entryLevel++;
    }
    if (candidate.needsSkills) {
      const extraction = extractSkills({ ...input, enrichment: candidate.enrichment }, index);
      for (const match of extraction.skills) skills.push({ candidate, match });
      skillStates.push(candidate);
    }
  }
  return { requirements, skills, skillStates, entryLevel };
}
