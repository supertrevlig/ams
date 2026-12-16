import {
  PREFERRED_CUES,
  REQUIRED_CUES,
  foldText,
} from './patterns.ts';
import { segmentText } from './sections.ts';
import {
  normalizeSkillTerm,
  type SkillCatalog,
  type SkillConceptRow,
  type SkillTermRow,
} from './taxonomy.ts';

export const SKILL_TEXT_CHARS = 100_000;
const SKILL_CONFIDENCE = 0.95;
const AMBIGUOUS_CONFIDENCE = 0.8;
const ENRICHMENT_MIN_PREDICTION = 0.5;
const MAX_TERM_TOKENS = 8;

export type SkillStatus = 'required' | 'preferred' | 'mentioned';
export type SkillMatchSource = 'lexicon' | 'enrichment';

export interface SkillInput {
  headline: string | null;
  briefDescription: string | null;
  documentText: string | null;
  enrichment: unknown;
}

export interface SkillMatch {
  skillId: string;
  label: string;
  status: SkillStatus;
  confidence: number;
  source: SkillMatchSource;
  evidence: string;
  section: string | null;
}

export interface SkillExtraction {
  skills: SkillMatch[];
  flags: string[];
}

export interface SkillIndexEntry {
  concept: SkillConceptRow;
  term: SkillTermRow;
}

export interface SkillIndex {
  byTerm: Map<string, SkillIndexEntry[]>;
  maxTokens: number;
}

// Concepts the user classified as employment terms, benefits, generic words,
// work contexts or acronym false positives. They are not skills.
const BLOCKED_CONCEPT_IDS = new Set([
  'AzJi_3Dp_Sm9', // Avtalsförsäkringar
  'z7wE_9xb_3jX', // Kollektivavtal
  'pxZi_bWS_MSr', // Lönestatistik
  'GWNh_Qjt_vK8', // Dokumentation
  'LsGo_Kh2_3kH', // Utvecklingsarbete
  'KG9j_WxP_ym2', // Verktyg
  'KKQV_aGF_bWq', // Webb
  'FGhF_q98_YE8', // Research
  'yXmf_iKi_7ci', // Logistik
  'DXNc_cU4_j4N', // Marknadsföring/Marknadskommunikation
  'MR4H_FFT_mTj', // Omvårdnad
  'TuUX_3Jo_wyq', // Vårdavdelning/Mottagning
  '73kE_uFW_vvT', // Primärvård
  'Yt2Z_1pY_MNz', // Äldreomsorg
  'FJjr_4pF_LEY', // Vårdcentral
  'NbjJ_WBY_FoA', // Hemsjukvård
  'YU6v_SsT_UBm', // Habilitering
  'PZVW_mPQ_Dem', // RAD, systemutvecklingsmetod
  'EuQB_NY1_ua2', // LAR/MSA
  'MTxX_S7e_dpp', // LAN
  'nTdr_FJz_ioy', // CAN, kommunikationsprotokoll
  'ob2k_Bcp_XHY', // MOST, kommunikationsprotokoll
  'KMuF_kLt_gbJ', // D, programmeringsspråk
  'c1VR_Sgw_DZ6', // Mark/infrastruktur-Autodesk MapGuide Enterprise
  'oMEe_671_WrH', // Smart, resebokningssystem
  'ePzH_pgt_BsZ', // ITS (internationell spedition)
  'mpL2_UvN_LnK', // FaR (Fysisk aktivitet på recept)
]);

// Broad descriptions of the work itself. They stay searchable as skills but
// are never required or preferred.
const WORK_DESCRIPTION_CONCEPTS = new Set([
  '91Ef_58Y_jX4', // Coaching/Coachning
  'xKTb_Ger_HCf', // Dataskyddsförordningen/GDPR
  '4y7C_Lsh_EPM', // Kvalitetskontroll
  'vVXb_pYT_E1z', // Läkemedel/Sjukvårdsprodukter
  'ZzN5_m7B_5CY', // Personalansvar
  'uwev_L2n_fpz', // Produktutveckling
  'iUew_moc_BRk', // Programmering
  'FYk9_RXp_7c5', // Redovisning
  'aHCV_VsV_LiD', // Ritningsläsning
  '74Mw_JUN_VKx', // Ständiga förbättringar/Lean
  'AEgv_4gP_ndv', // Teknisk dokumentation
  'QNZ3_uWX_JmZ', // Övervakning
]);

const CREDENTIAL_LABEL = /(?:examen|utbildning\b|lärarlegitimation)/i;

function blockedConcept(concept: SkillConceptRow): boolean {
  return (
    BLOCKED_CONCEPT_IDS.has(concept.concept_id) ||
    CREDENTIAL_LABEL.test(concept.preferred_label)
  );
}

const BLOCKED_SINGLE_TERMS = new Set([
  'vi',
  'ar',
  'far',
  'its',
  'can',
  'cover',
  'it',
  'jag',
  'du',
  'man',
  'var',
  'har',
  'med',
  'for',
  'the',
  'and',
  'of',
  'in',
  'to',
  'a',
  'i',
  'is',
  'as',
  'at',
  'on',
  'or',
  'be',
  'by',
  'do',
]);

const AMBIGUOUS_CONTEXTS: Record<string, RegExp> = {
  access: /\b(?:microsoft access|databas|database|sql)\b/,
  balans: /\b(?:redovisning|bokforing|balansrakning)\b/,
  go: /\b(?:golang|java|python|c\+\+|c#|kotlin|rust|programmer|utveckl|mjukvar|backend|software|kod)\b/,
  r: /\b(?:python|sql|statistik|dataanalys|programmer|utveckl|analys|rstudio|rstats)\b/,
  c: /\b(?:java|python|c\+\+|c#|kotlin|programmer|utveckl|embedded|inbyggd|mjukvar)\b/,
  spring: /\b(?:spring boot|spring framework|java|backend|utveckl|programmer|mjukvar)\b/,
  react: /\b(?:react\.?js|reactjs|frontend|front-end|javascript|utveckl)\b/,
  swift: /\b(?:swiftui|ios|programmer|utveckl|mjukvar)\b/,
  dart: /\b(?:flutter|programmer|utveckl|mjukvar)\b/,
  scala: /\b(?:programmer|utveckl|mjukvar|spark|java|python|c\+\+|c#|kotlin|rust)\b/,
  node: /\b(?:node\.?js|nodejs|javascript|backend|utveckl)\b/,
  excel: /\b(?:microsoft excel|excel kunskaper|kunskaper i excel|avancerad excel|pivot|kalkyl)\b/,
  office: /\b(?:microsoft office|office paketet|word|excel|powerpoint)\b/,
  word: /\b(?:microsoft word|word och excel|office)\b/,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function bodyText(input: SkillInput): { text: string; truncated: boolean } {
  const body =
    input.documentText !== null && input.documentText.trim() !== ''
      ? input.documentText
      : (input.briefDescription ?? '');
  const combined = [input.headline ?? '', body]
    .filter((part) => part !== '')
    .join('\n');
  const characters = Array.from(combined);
  if (characters.length <= SKILL_TEXT_CHARS) {
    return { text: combined, truncated: false };
  }
  return {
    text: characters.slice(0, SKILL_TEXT_CHARS).join(''),
    truncated: true,
  };
}

export function buildSkillIndex(catalog: SkillCatalog): SkillIndex {
  const active = new Map<string, SkillConceptRow>();
  for (const concept of catalog.concepts) {
    if (!concept.deprecated && !blockedConcept(concept)) {
      active.set(concept.concept_id, concept);
    }
  }

  const byTerm = new Map<string, SkillIndexEntry[]>();
  for (const term of catalog.terms) {
    const concept = active.get(term.concept_id);
    if (concept === undefined || term.normalized === '') {
      continue;
    }
    if (
      !term.normalized.includes(' ') &&
      BLOCKED_SINGLE_TERMS.has(term.normalized)
    ) {
      continue;
    }
    const entries = byTerm.get(term.normalized) ?? [];
    if (!entries.some((entry) => entry.concept.concept_id === concept.concept_id)) {
      entries.push({ concept, term });
      byTerm.set(term.normalized, entries);
    }
  }

  let maxTokens = 1;
  for (const key of byTerm.keys()) {
    maxTokens = Math.max(maxTokens, key.split(' ').length);
  }
  return { byTerm, maxTokens: Math.min(MAX_TERM_TOKENS, maxTokens) };
}

function statusFor(
  section: 'required' | 'preferred' | 'neutral',
  normalized: string,
): SkillStatus {
  if (PREFERRED_CUES.test(normalized)) {
    return 'preferred';
  }
  if (REQUIRED_CUES.test(normalized)) {
    return 'required';
  }
  if (section === 'required') {
    return 'required';
  }
  if (section === 'preferred') {
    return 'preferred';
  }
  return 'mentioned';
}

function programmingContext(normalized: string): boolean {
  return /\b(?:programmer\w*|utveckl\w*|mjukvar\w*|software|kod|backend|frontend|front-end|java|python|javascript|typescript|c\+\+|c#|kotlin|rust|scala|golang)\b/.test(
    normalized,
  );
}

function resolveEntries(
  entries: readonly SkillIndexEntry[],
  normalized: string,
  key: string,
): SkillIndexEntry {
  if (entries.length === 1) {
    return entries[0];
  }
  const programming = programmingContext(normalized);
  const scored = entries.map((entry) => {
    let score = entry.term.kind === 'preferred' ? 1 : 0;
    if (entry.term.normalized === key) {
      score += 2;
    }
    if (
      programming &&
      /(?:programmeringssprak|ramverk|programmeringsverktyg)/.test(
        foldText(entry.concept.preferred_label),
      )
    ) {
      score += 3;
    }
    return { entry, score };
  });
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.entry.concept.preferred_label.localeCompare(
        b.entry.concept.preferred_label,
      ) ||
      a.entry.concept.concept_id.localeCompare(b.entry.concept.concept_id),
  );
  return scored[0].entry;
}

interface SegmentMatches {
  matches: SkillMatch[];
  ambiguous: boolean;
}

function matchSegment(
  segment: { text: string; section: 'required' | 'preferred' | 'neutral'; heading: string | null },
  index: SkillIndex,
): SegmentMatches {
  const normalized = normalizeSkillTerm(segment.text);
  const tokens = normalized.split(' ').filter((token) => token !== '');
  const matches: SkillMatch[] = [];
  let ambiguous = false;
  let position = 0;

  while (position < tokens.length) {
    let matched = false;
    const max = Math.min(index.maxTokens, tokens.length - position);
    for (let length = max; length >= 1; length--) {
      const key = tokens.slice(position, position + length).join(' ');
      const entries = index.byTerm.get(key);
      if (entries === undefined) {
        continue;
      }
      const context = AMBIGUOUS_CONTEXTS[key];
      if (context !== undefined && !context.test(normalized)) {
        continue;
      }
      const entry = resolveEntries(entries, normalized, key);
      const status = WORK_DESCRIPTION_CONCEPTS.has(entry.concept.concept_id)
        ? 'mentioned'
        : statusFor(segment.section, normalized);
      matches.push({
        skillId: entry.concept.concept_id,
        label: entry.concept.preferred_label,
        status,
        confidence:
          context === undefined ? SKILL_CONFIDENCE : AMBIGUOUS_CONFIDENCE,
        source: 'lexicon',
        evidence: segment.text,
        section: segment.heading,
      });
      if (context !== undefined) {
        ambiguous = true;
      }
      position += length;
      matched = true;
      break;
    }
    if (!matched) {
      position += 1;
    }
  }

  return { matches, ambiguous };
}

function enrichmentCompetencies(value: unknown): Array<{
  term: string | null;
  label: string | null;
  prediction: number;
}> {
  let root: unknown = value;
  if (typeof value === 'string') {
    try {
      root = JSON.parse(value);
    } catch {
      return [];
    }
  }
  const record = asRecord(root);
  const result = asRecord(record?.enriched_result);
  const candidates = asRecord(result?.enriched_candidates);
  const competencies = asArray(candidates?.competencies);
  const out: Array<{ term: string | null; label: string | null; prediction: number }> = [];
  for (const raw of competencies) {
    const entry = asRecord(raw);
    if (entry === null) {
      continue;
    }
    const prediction = Number(entry.prediction);
    if (!Number.isFinite(prediction) || prediction < ENRICHMENT_MIN_PREDICTION) {
      continue;
    }
    const term = asString(entry.term);
    const label = asString(entry.concept_label);
    if (term === null && label === null) {
      continue;
    }
    out.push({ term, label, prediction });
  }
  return out;
}

const STATUS_RANK: Record<SkillStatus, number> = {
  mentioned: 1,
  preferred: 2,
  required: 3,
};

function mergeMatch(map: Map<string, SkillMatch>, match: SkillMatch): void {
  const current = map.get(match.skillId);
  if (current === undefined) {
    map.set(match.skillId, match);
    return;
  }
  const rank = STATUS_RANK[match.status] - STATUS_RANK[current.status];
  if (
    rank > 0 ||
    (rank === 0 &&
      (match.confidence > current.confidence ||
        (match.confidence === current.confidence &&
          match.source === 'lexicon' &&
          current.source === 'enrichment')))
  ) {
    map.set(match.skillId, match);
  }
}

export function extractSkills(input: SkillInput, index: SkillIndex): SkillExtraction {
  const { text, truncated } = bodyText(input);
  const bySkill = new Map<string, SkillMatch>();
  const flags = new Set<string>();
  let ambiguous = false;

  for (const segment of segmentText(text)) {
    const result = matchSegment(segment, index);
    if (result.ambiguous) {
      ambiguous = true;
    }
    for (const match of result.matches) {
      mergeMatch(bySkill, match);
    }
  }

  let enrichmentUsed = false;
  for (const competency of enrichmentCompetencies(input.enrichment)) {
    const key = normalizeSkillTerm(competency.term ?? competency.label ?? '');
    const labelKey = normalizeSkillTerm(competency.label ?? '');
    const entries =
      index.byTerm.get(key) ?? (labelKey === '' ? undefined : index.byTerm.get(labelKey));
    if (entries === undefined) {
      continue;
    }
    const entry = resolveEntries(entries, `${key} ${labelKey}`, key);
    const confidence = Math.min(0.95, Math.max(0.5, competency.prediction));
    const match: SkillMatch = {
      skillId: entry.concept.concept_id,
      label: entry.concept.preferred_label,
      status: 'mentioned',
      confidence,
      source: 'enrichment',
      evidence: competency.term ?? competency.label ?? '',
      section: null,
    };
    const current = bySkill.get(match.skillId);
    if (current === undefined) {
      bySkill.set(match.skillId, match);
      enrichmentUsed = true;
    } else if (
      current.source === 'enrichment' &&
      confidence > current.confidence
    ) {
      bySkill.set(match.skillId, match);
      enrichmentUsed = true;
    }
  }

  if (truncated) {
    flags.add('truncated_text');
  }
  if (ambiguous) {
    flags.add('ambiguous_skill');
  }
  if (enrichmentUsed) {
    flags.add('enrichment_used');
  }
  if (bySkill.size === 0) {
    flags.add('no_skills');
  }

  const skills = [...bySkill.values()].sort(
    (a, b) =>
      STATUS_RANK[b.status] - STATUS_RANK[a.status] ||
      a.label.localeCompare(b.label) ||
      a.skillId.localeCompare(b.skillId),
  );

  return { skills, flags: [...flags].sort() };
}
