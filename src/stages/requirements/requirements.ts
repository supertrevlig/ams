import {
  APPLICANT_CONTEXT,
  BENEFIT_CONTEXT,
  CERTIFICATION_PATTERNS,
  CREDENTIAL_TOKEN,
  EDUCATION_PATTERNS,
  COMPENSATION_CONTEXT,
  EMPLOYER_CONTEXT,
  EXPERIENCE_ADJECTIVE,
  EXPERIENCE_MIN,
  EXPERIENCE_MENTION,
  EXPERIENCE_PLUS,
  EXPERIENCE_VAGUE,
  EXPERIENCE_RANGE,
  EXPERIENCE_YEARS,
  JUNIOR_PATTERNS,
  LANGUAGE_CUE,
  LANGUAGE_LEVEL,
  LANGUAGES,
  GENERIC_EDUCATION,
  LICENSE_CODES,
  LICENSE_CODES_MENTION,
  LICENSE_MENTION,
  LICENSE_PREFIX,
  NAMED_EDUCATION_TOKEN,
  NO_EDUCATION_PATTERNS,
  NO_EXPERIENCE_PATTERNS,
  PREFERRED_CUES,
  REQUIRED_CUES,
  STRONG_EDUCATION,
  TRAINING_OFFERED_PATTERNS,
  foldText,
  type EducationLevel,
  type RequirementCategory,
} from './patterns.ts';
import { segmentText, type TextSegment } from './sections.ts';

export const REQUIREMENTS_TEXT_CHARS = 100_000;

const EXPERIENCE_NUMERIC_CONFIDENCE = 0.95;
const EXPERIENCE_GENERIC_CONFIDENCE = 0.75;
const EDUCATION_CONFIDENCE = 0.9;
const LICENSE_CONFIDENCE = 0.95;
const CERTIFICATION_CONFIDENCE = 0.85;
const LANGUAGE_CONFIDENCE = 0.8;
const EXPLICIT_NONE_CONFIDENCE = 0.9;
const ENTRY_LEVEL_CONFIDENCE = 0.9;

const EDUCATION_LABELS: Record<EducationLevel, string> = {
  none: 'ingen utbildning',
  primary: 'grundskola',
  secondary: 'gymnasieutbildning',
  postsecondary: 'yrkeshögskola/eftergymnasial',
  degree: 'högskole-/universitetsutbildning',
};

const EDUCATION_RANK: Record<EducationLevel, number> = {
  none: 0,
  primary: 1,
  secondary: 2,
  postsecondary: 3,
  degree: 4,
};

export type LanguageLevel = 'basic' | 'fluent' | 'native' | 'unspecified';

export interface RequirementInput {
  headline: string | null;
  briefDescription: string | null;
  documentText: string | null;
}

export interface RequirementItem {
  category: RequirementCategory;
  value: string;
  evidence: string;
  section: string | null;
  confidence: number;
}

export interface LanguageRequirement {
  language: string;
  level: LanguageLevel;
  required: boolean;
  evidence: string;
}

export interface EvidenceSnippet {
  text: string;
  section: string | null;
  category: string;
  confidence: number;
}

export interface RequirementExtraction {
  requirementsStated: boolean;
  entryLevel: boolean;
  entryLevelConfidence: number;
  experienceRequired: boolean | null;
  experienceMinYears: number | null;
  experienceMaxYears: number | null;
  educationLevel: EducationLevel | null;
  educationRequired: boolean | null;
  licenseRequired: boolean | null;
  licenseCodes: string[];
  languages: LanguageRequirement[];
  certifications: string[];
  requiredItems: RequirementItem[];
  preferredItems: RequirementItem[];
  evidence: EvidenceSnippet[];
  method: 'rule';
  confidence: number | null;
  flags: string[];
}

interface Context {
  required: boolean;
  preferred: boolean;
  unclear: boolean;
}

interface ExperienceMatch {
  min: number | null;
  max: number | null;
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

interface EducationMatch {
  level: EducationLevel;
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

interface LicenseMatch {
  codes: string[];
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

interface CertificationMatch {
  value: string;
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

interface CredentialMatch {
  value: string;
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

interface EducationItemMatch {
  value: string;
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

interface LanguageMatch {
  code: string;
  level: LanguageLevel;
  required: boolean;
  confidence: number;
  evidence: string;
  section: string | null;
}

function trimText(value: string | null): string {
  return value === null ? '' : value;
}

function bodyText(input: RequirementInput): { text: string; truncated: boolean } {
  const body =
    input.documentText !== null && input.documentText.trim() !== ''
      ? input.documentText
      : trimText(input.briefDescription);
  const combined = [trimText(input.headline), body]
    .filter((part) => part !== '')
    .join('\n');
  const characters = Array.from(combined);
  if (characters.length <= REQUIREMENTS_TEXT_CHARS) {
    return { text: combined, truncated: false };
  }
  return {
    text: characters.slice(0, REQUIREMENTS_TEXT_CHARS).join(''),
    truncated: true,
  };
}

function contextFor(segment: TextSegment, folded: string): Context {
  if (PREFERRED_CUES.test(folded)) {
    return { required: false, preferred: true, unclear: false };
  }
  if (REQUIRED_CUES.test(folded)) {
    return { required: true, preferred: false, unclear: false };
  }
  if (segment.section === 'required') {
    return { required: true, preferred: false, unclear: false };
  }
  if (segment.section === 'preferred') {
    return { required: false, preferred: true, unclear: false };
  }
  return { required: true, preferred: false, unclear: true };
}

function adjustConfidence(base: number, context: Context): number {
  const value = context.unclear ? base - 0.15 : base;
  return Math.max(0.5, Math.min(0.99, value));
}

function experienceMatch(folded: string): { min: number | null; max: number | null } | null {
  if (
    /\butbildning\b/.test(folded) &&
    !/\berfarenhet\b/.test(folded) &&
    !/\bexperience\b/.test(folded)
  ) {
    return null;
  }

  const range = EXPERIENCE_RANGE.exec(folded);
  if (range !== null) {
    const before = folded.slice(Math.max(0, range.index - 24), range.index);
    if (/\b(?:alder|aldrar|barn|barnen|ungdomar|personer)\s*$/.test(before)) {
      return null;
    }
    return { min: Number(range[1]), max: Number(range[2]) };
  }
  const min = EXPERIENCE_MIN.exec(folded);
  if (min !== null) {
    return { min: Number(min[1]), max: null };
  }
  const plus = EXPERIENCE_PLUS.exec(folded);
  if (plus !== null) {
    return { min: Number(plus[1]), max: null };
  }
  const years = EXPERIENCE_YEARS.exec(folded);
  if (years !== null) {
    return { min: Number(years[1]), max: null };
  }
  if (
    EXPERIENCE_VAGUE.test(folded) ||
    EXPERIENCE_MENTION.test(folded) ||
    EXPERIENCE_ADJECTIVE.test(folded)
  ) {
    return { min: null, max: null };
  }
  return null;
}

function educationLevel(folded: string): EducationLevel | null {
  for (const entry of EDUCATION_PATTERNS) {
    if (entry.pattern.test(folded)) {
      return entry.level;
    }
  }
  return null;
}

function licenseCodes(folded: string): string[] {
  const prefix = LICENSE_PREFIX.exec(folded);
  if (prefix !== null) {
    return [prefix[1].toUpperCase()];
  }
  const behorighet = LICENSE_CODES_MENTION.exec(folded);
  if (behorighet !== null) {
    const codes: string[] = [];
    for (const token of behorighet[1].split(/[\s,]+|och/)) {
      if (LICENSE_CODES.has(token) && !codes.includes(token)) {
        codes.push(token.toUpperCase());
      }
    }
    return codes;
  }
  const index = folded.indexOf('korkort');
  if (index === -1) {
    return [];
  }
  const tail = folded.slice(index + 'korkort'.length).trim();
  const codes: string[] = [];
  for (const token of tail.split(/\s+/).slice(0, 6)) {
    if (LICENSE_CODES.has(token) && !codes.includes(token)) {
      codes.push(token.toUpperCase());
    }
  }
  return codes;
}

function languageLevel(folded: string): LanguageLevel {
  if (LANGUAGE_LEVEL.fluent.test(folded)) {
    return 'fluent';
  }
  if (LANGUAGE_LEVEL.native.test(folded)) {
    return 'native';
  }
  if (LANGUAGE_LEVEL.basic.test(folded)) {
    return 'basic';
  }
  return 'unspecified';
}

function addEvidence(
  evidence: EvidenceSnippet[],
  segment: TextSegment,
  category: string,
  confidence: number,
  max: number,
): void {
  if (evidence.length >= max) {
    return;
  }
  if (evidence.some((entry) => entry.text === segment.text)) {
    return;
  }
  evidence.push({
    text: segment.text,
    section: segment.heading,
    category,
    confidence,
  });
}

function addItem(list: RequirementItem[], item: RequirementItem): void {
  const existing = list.find(
    (entry) => entry.category === item.category && entry.value === item.value,
  );
  if (existing === undefined) {
    list.push(item);
  } else if (item.confidence > existing.confidence) {
    existing.confidence = item.confidence;
    existing.evidence = item.evidence;
    existing.section = item.section;
  }
}

function highestLevel(matches: readonly EducationMatch[]): EducationLevel {
  return matches.reduce<EducationLevel>(
    (best, match) =>
      EDUCATION_RANK[match.level] > EDUCATION_RANK[best] ? match.level : best,
    'none',
  );
}

const EXPERIENCE_QUALIFIER_PATTERN =
  /\b([\p{L}\p{N}_-]*erfarenhet|erfaren|experience(?:d)?)\s+(av|från|inom|med|i|som|på|kring|gällande|rörande|in|with|of|from|as|using|regarding)\s+/giu;

const QUALIFIER_BOUNDARIES: readonly RegExp[] = [
  /[.!?](?=\s|$)/u,
  /\s+[-–—]\s*/u,
  /[,;]?\s+(?:är|krävs|behövs|erfordras|förutsätts|ska|skall|kan|måste|meriterande|önskvärt|önskvärd|önskade|önskas|gärna|helst|företrädesvis|dock|ett\s+krav|inget\s+krav|inte\s+ett\s+krav|ett\s+plus|en\s+fördel)\b/iu,
  /[,;]?\s+men\b/iu,
  /\s+och\s+(?:är|har|kan|vill|ska|kommer)\b/iu,
  /[,;]?\s+(?:is|are|was|were|required|preferred|desired|needed|must|should|will|would|preferably|ideally|a\s+plus|an?\s+advantage|plus|bonus|but|however)\b/iu,
  /\s+(?:and|or)\s+(?:is|are|you|must|should|will|have|has)\b/iu,
];

function lowerInitial(value: string): string {
  if (/^\p{Lu}\p{Ll}/u.test(value)) {
    return value[0].toLowerCase() + value.slice(1);
  }
  return value;
}

/**
 * A generic experience match has no years, so use the qualified phrase from
 * the evidence instead of storing the bare word "erfarenhet". Returns null
 * when the mention has no usable qualifier.
 */
function experienceQualifier(evidence: string): string | null {
  for (const match of evidence.matchAll(EXPERIENCE_QUALIFIER_PATTERN)) {
    const raw = evidence.slice((match.index ?? 0) + match[0].length);
    let cut = raw.length;
    for (const boundary of QUALIFIER_BOUNDARIES) {
      const found = boundary.exec(raw);
      if (found !== null && found.index < cut) {
        cut = found.index;
      }
    }
    let value = raw
      .slice(0, cut)
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[\s,;:.\-–—]+|[\s,;:.\-–—]+$/gu, '');
    value = value.replace(
      /\s+(?:och|eller|samt|or|and|men|but|som|att|för|med|av|på|i|till|the|a|an)$/iu,
      '',
    );
    value = value.replace(/[\s,;:.\-–—]+$/u, '');
    if (value.length < 2 || !/\p{L}/u.test(value)) {
      continue;
    }
    return `${lowerInitial(match[1] ?? '')} ${match[2] ?? ''} ${value}`;
  }
  return null;
}

function experienceValue(match: ExperienceMatch): string | null {
  if (match.min !== null && match.max !== null) {
    return `${match.min}-${match.max} års erfarenhet`;
  }
  if (match.min !== null) {
    return `${match.min}+ års erfarenhet`;
  }
  return experienceQualifier(match.evidence);
}

function strongestExperience(
  matches: readonly ExperienceMatch[],
): ExperienceMatch | null {
  if (matches.length === 0) {
    return null;
  }
  const numeric = matches.filter((match) => match.min !== null);
  if (numeric.length > 0) {
    return numeric.reduce((best, match) =>
      (match.min ?? 0) > (best.min ?? 0) ? match : best,
    );
  }
  for (const match of matches) {
    if (experienceQualifier(match.evidence) !== null) {
      return match;
    }
  }
  return null;
}

function topEducation(matches: readonly EducationMatch[]): EducationMatch | null {
  if (matches.length === 0) {
    return null;
  }
  return matches.reduce((best, match) =>
    EDUCATION_RANK[match.level] > EDUCATION_RANK[best.level] ? match : best,
  );
}

function licenseValue(codes: readonly string[]): string {
  return codes.length === 0 ? 'körkort' : `körkort ${codes.join(', ')}`;
}

export function extractRequirements(input: RequirementInput): RequirementExtraction {
  const { text, truncated } = bodyText(input);
  const segments = segmentText(text);

  const experienceMatches: ExperienceMatch[] = [];
  const educationMatches: EducationMatch[] = [];
  const licenseMatches: LicenseMatch[] = [];
  const certificationMatches: CertificationMatch[] = [];
  const credentialMatches: CredentialMatch[] = [];
  const educationItemMatches: EducationItemMatch[] = [];
  const languageMatches: LanguageMatch[] = [];
  const evidence: EvidenceSnippet[] = [];
  const flags = new Set<string>();

  let explicitNoExperience = false;
  let explicitNoEducation = false;
  let trainingOffered = false;
  let juniorSignal = false;
  let contextUnclear = false;
  let contradiction = false;

  for (const segment of segments) {
    const folded = foldText(segment.text);
    if (folded === '') {
      continue;
    }
    const context = contextFor(segment, folded);
    let segmentMatched = false;

    const noExperience = NO_EXPERIENCE_PATTERNS.some((pattern) => pattern.test(folded));
    const noEducation = NO_EDUCATION_PATTERNS.some((pattern) => pattern.test(folded));
    const training = TRAINING_OFFERED_PATTERNS.some((pattern) => pattern.test(folded));
    const compensation = COMPENSATION_CONTEXT.test(folded);
    const benefit = BENEFIT_CONTEXT.test(folded);
    const applicantCue = APPLICANT_CONTEXT.test(folded);
    const employer = EMPLOYER_CONTEXT.test(folded) && !applicantCue;
    if (JUNIOR_PATTERNS.some((pattern) => pattern.test(folded))) {
      juniorSignal = true;
    }
    if (training) {
      trainingOffered = true;
      flags.add('training_offered');
    }

    if (noExperience) {
      explicitNoExperience = true;
      segmentMatched = true;
      flags.add('explicit_no_experience');
      addEvidence(
        evidence,
        segment,
        'experience',
        EXPLICIT_NONE_CONFIDENCE,
        5,
      );
    }

    if (noEducation) {
      explicitNoEducation = true;
      segmentMatched = true;
      flags.add('explicit_no_education');
      addEvidence(evidence, segment, 'education', EXPLICIT_NONE_CONFIDENCE, 5);
    }

    if (!compensation && !benefit && !employer) {
      if (!noExperience || context.preferred) {
        const years = experienceMatch(folded);
        const generic = years !== null && years.min === null;
        const neutral = segment.section === 'neutral';
        if (
          years !== null &&
          (!generic || !neutral || context.preferred || REQUIRED_CUES.test(folded) || applicantCue)
        ) {
          const confidence = adjustConfidence(
            years.min === null ? EXPERIENCE_GENERIC_CONFIDENCE : EXPERIENCE_NUMERIC_CONFIDENCE,
            context,
          );
          experienceMatches.push({
            min: years.min,
            max: years.max,
            required: noExperience ? false : context.required,
            confidence,
            evidence: segment.text,
            section: segment.heading,
          });
          segmentMatched = true;
          addEvidence(evidence, segment, 'experience', confidence, 5);
        }
      }
    }

    if (
      !compensation &&
      !benefit &&
      !noEducation &&
      (!training || REQUIRED_CUES.test(folded))
    ) {
      const values = new Set([
        ...(folded.match(CREDENTIAL_TOKEN) ?? []),
        ...(folded.match(NAMED_EDUCATION_TOKEN) ?? []),
      ]);
      for (const value of values) {
        const confidence = adjustConfidence(EDUCATION_CONFIDENCE, context);
        credentialMatches.push({
          value,
          required: context.required,
          confidence,
          evidence: segment.text,
          section: segment.heading,
        });
        segmentMatched = true;
        addEvidence(evidence, segment, 'credential', confidence, 5);
      }
    }

    if (
      !compensation &&
      !benefit &&
      !noEducation &&
      (!training || educationLevel(folded) !== null)
    ) {
      const level = educationLevel(folded);
      const neutral = segment.section === 'neutral';
      if (
        level !== null &&
        (!neutral ||
          context.preferred ||
          REQUIRED_CUES.test(folded) ||
          applicantCue ||
          STRONG_EDUCATION.test(folded))
      ) {
        const confidence = adjustConfidence(EDUCATION_CONFIDENCE, context);
        educationMatches.push({
          level,
          required: context.required,
          confidence,
          evidence: segment.text,
          section: segment.heading,
        });
        segmentMatched = true;
        addEvidence(evidence, segment, 'education', confidence, 5);
        if (explicitNoEducation && context.required) {
          contradiction = true;
        }
      } else if (
        level === null &&
        !training &&
        !benefit &&
        REQUIRED_CUES.test(folded) &&
        GENERIC_EDUCATION.test(folded)
      ) {
        const confidence = adjustConfidence(EDUCATION_CONFIDENCE, context);
        educationItemMatches.push({
          value: 'utbildning',
          required: context.required,
          confidence,
          evidence: segment.text,
          section: segment.heading,
        });
        segmentMatched = true;
        addEvidence(evidence, segment, 'education', confidence, 5);
      }
    }

    if (
      !compensation &&
      (LICENSE_MENTION.test(folded) || LICENSE_CODES_MENTION.test(folded))
    ) {
      const codes = licenseCodes(folded);
      const confidence = adjustConfidence(LICENSE_CONFIDENCE, context);
      licenseMatches.push({
        codes,
        required: context.required,
        confidence,
        evidence: segment.text,
        section: segment.heading,
      });
      segmentMatched = true;
      addEvidence(evidence, segment, 'license', confidence, 5);
    }

    for (const entry of compensation ? [] : CERTIFICATION_PATTERNS) {
      if (entry.pattern.test(folded)) {
        const confidence = adjustConfidence(CERTIFICATION_CONFIDENCE, context);
        certificationMatches.push({
          value: entry.value,
          required: context.required,
          confidence,
          evidence: segment.text,
          section: segment.heading,
        });
        segmentMatched = true;
        addEvidence(evidence, segment, 'certification', confidence, 5);
      }
    }

    if (!compensation && (LANGUAGE_CUE.test(folded) || segment.section !== 'neutral')) {
      for (const entry of LANGUAGES) {
        if (entry.pattern.test(folded)) {
          const confidence = adjustConfidence(LANGUAGE_CONFIDENCE, context);
          languageMatches.push({
            code: entry.code,
            level: languageLevel(folded),
            required: context.required,
            confidence,
            evidence: segment.text,
            section: segment.heading,
          });
          segmentMatched = true;
          addEvidence(evidence, segment, 'language', confidence, 5);
        }
      }
    }

    if (context.unclear && segmentMatched) {
      contextUnclear = true;
    }
  }

  if (explicitNoExperience) {
    const strong = /\b(?:krav|kravs|kravet|maste|ska ha|forutsatter|minst)\b/;
    for (const match of experienceMatches) {
      if (match.required && match.min === null && !strong.test(foldText(match.evidence))) {
        match.required = false;
      }
    }
  }
  const requiredExperience = experienceMatches.filter((match) => match.required);
  const preferredExperience = experienceMatches.filter((match) => !match.required);
  let experienceRequired: boolean | null = null;
  let experienceMinYears: number | null = null;
  let experienceMaxYears: number | null = null;

  if (explicitNoExperience && requiredExperience.length === 0) {
    experienceRequired = false;
  } else if (requiredExperience.length > 0) {
    experienceRequired = true;
    const numeric = requiredExperience.filter((match) => match.min !== null);
    if (numeric.length > 0) {
      const strongest = numeric.reduce((best, match) =>
        (match.min ?? 0) > (best.min ?? 0) ? match : best,
      );
      experienceMinYears = strongest.min;
      experienceMaxYears = strongest.max;
    }
    if (explicitNoExperience) {
      contradiction = true;
    }
  } else if (preferredExperience.length > 0) {
    experienceRequired = false;
  }

  const requiredEducation = educationMatches.filter((match) => match.required);
  const preferredEducation = educationMatches.filter((match) => !match.required);
  const requiredCredentials = credentialMatches.filter((match) => match.required);
  const preferredCredentials = credentialMatches.filter((match) => !match.required);
  const requiredEducationItems = educationItemMatches.filter((match) => match.required);
  const preferredEducationItems = educationItemMatches.filter((match) => !match.required);
  let educationRequired: boolean | null = null;
  let education: EducationLevel | null = null;

  if (
    requiredEducation.length > 0 ||
    requiredCredentials.length > 0 ||
    requiredEducationItems.length > 0
  ) {
    educationRequired = true;
    education =
      requiredEducation.length > 0 ? highestLevel(requiredEducation) : null;
    if (explicitNoEducation) {
      contradiction = true;
    }
  } else if (explicitNoEducation) {
    educationRequired = false;
    education = 'none';
  } else if (
    preferredEducation.length > 0 ||
    preferredCredentials.length > 0 ||
    preferredEducationItems.length > 0
  ) {
    educationRequired = false;
    education =
      preferredEducation.length > 0 ? highestLevel(preferredEducation) : null;
  }

  const requiredLicense = licenseMatches.filter((match) => match.required);
  const preferredLicense = licenseMatches.filter((match) => !match.required);
  let licenseRequired: boolean | null = null;
  const licenseCodesSet = new Set<string>();
  for (const match of licenseMatches) {
    for (const code of match.codes) {
      licenseCodesSet.add(code);
    }
  }
  if (requiredLicense.length > 0) {
    licenseRequired = true;
  } else if (preferredLicense.length > 0) {
    licenseRequired = false;
  }

  const requiredItems: RequirementItem[] = [];
  const preferredItems: RequirementItem[] = [];

  const requiredExperienceItem = strongestExperience(requiredExperience);
  if (experienceRequired === true && requiredExperienceItem !== null) {
    const value = experienceValue(requiredExperienceItem);
    if (value !== null) {
      addItem(requiredItems, {
        category: 'experience',
        value,
        evidence: requiredExperienceItem.evidence,
        section: requiredExperienceItem.section,
        confidence: requiredExperienceItem.confidence,
      });
    }
  }
  const preferredExperienceItem = strongestExperience(preferredExperience);
  if (preferredExperienceItem !== null) {
    const value = experienceValue(preferredExperienceItem);
    if (value !== null) {
      addItem(preferredItems, {
        category: 'experience',
        value,
        evidence: preferredExperienceItem.evidence,
        section: preferredExperienceItem.section,
        confidence: preferredExperienceItem.confidence,
      });
    }
  }

  const requiredEducationItem = topEducation(requiredEducation);
  if (requiredEducationItem !== null) {
    addItem(requiredItems, {
      category: 'education',
      value: EDUCATION_LABELS[requiredEducationItem.level],
      evidence: requiredEducationItem.evidence,
      section: requiredEducationItem.section,
      confidence: requiredEducationItem.confidence,
    });
  }
  const preferredEducationItem = topEducation(preferredEducation);
  if (preferredEducationItem !== null) {
    addItem(preferredItems, {
      category: 'education',
      value: EDUCATION_LABELS[preferredEducationItem.level],
      evidence: preferredEducationItem.evidence,
      section: preferredEducationItem.section,
      confidence: preferredEducationItem.confidence,
    });
  }

  for (const match of requiredEducationItems) {
    addItem(requiredItems, {
      category: 'education',
      value: match.value,
      evidence: match.evidence,
      section: match.section,
      confidence: match.confidence,
    });
  }
  for (const match of preferredEducationItems) {
    addItem(preferredItems, {
      category: 'education',
      value: match.value,
      evidence: match.evidence,
      section: match.section,
      confidence: match.confidence,
    });
  }

  for (const match of requiredCredentials) {
    addItem(requiredItems, {
      category: 'credential',
      value: match.value,
      evidence: match.evidence,
      section: match.section,
      confidence: match.confidence,
    });
  }
  for (const match of preferredCredentials) {
    addItem(preferredItems, {
      category: 'credential',
      value: match.value,
      evidence: match.evidence,
      section: match.section,
      confidence: match.confidence,
    });
  }

  const requiredLicenseItem = requiredLicense[0];
  if (requiredLicenseItem !== undefined) {
    addItem(requiredItems, {
      category: 'license',
      value: licenseValue([...licenseCodesSet].sort()),
      evidence: requiredLicenseItem.evidence,
      section: requiredLicenseItem.section,
      confidence: requiredLicenseItem.confidence,
    });
  }
  const preferredLicenseItem = preferredLicense[0];
  if (preferredLicenseItem !== undefined) {
    addItem(preferredItems, {
      category: 'license',
      value: licenseValue([...licenseCodesSet].sort()),
      evidence: preferredLicenseItem.evidence,
      section: preferredLicenseItem.section,
      confidence: preferredLicenseItem.confidence,
    });
  }

  const certifications = new Set<string>();
  for (const match of certificationMatches) {
    certifications.add(match.value);
    addItem(match.required ? requiredItems : preferredItems, {
      category: 'certification',
      value: match.value,
      evidence: match.evidence,
      section: match.section,
      confidence: match.confidence,
    });
  }

  const languageChoices = new Map<string, LanguageMatch>();
  for (const match of languageMatches) {
    const current = languageChoices.get(match.code);
    if (current === undefined || (match.required && !current.required)) {
      languageChoices.set(match.code, match);
    }
  }
  const languages: LanguageRequirement[] = [];
  for (const match of languageChoices.values()) {
    const name = LANGUAGES.find((entry) => entry.code === match.code)?.name ?? match.code;
    languages.push({
      language: match.code,
      level: match.level,
      required: match.required,
      evidence: match.evidence,
    });
    addItem(match.required ? requiredItems : preferredItems, {
      category: 'language',
      value: `${name} (${match.level})`,
      evidence: match.evidence,
      section: match.section,
      confidence: match.confidence,
    });
  }

  const requirementsStated =
    requiredItems.length > 0 ||
    preferredItems.length > 0 ||
    requiredExperience.length > 0 ||
    preferredExperience.length > 0 ||
    explicitNoExperience ||
    explicitNoEducation;
  // A language requirement is compatible with entry level; a degree, license,
  // certification or prior experience is not.
  const blockingRequiredItems = requiredItems.filter(
    (item) => item.category !== 'language',
  );
  const entryLevel =
    (explicitNoExperience || explicitNoEducation) &&
    educationRequired !== true &&
    licenseRequired !== true &&
    blockingRequiredItems.length === 0;

  if (contradiction) {
    flags.add('contradiction');
  }
  if (contextUnclear) {
    flags.add('context_unclear');
  }
  if (juniorSignal) {
    flags.add('junior_signal');
  }
  if (truncated) {
    flags.add('truncated_text');
  }
  if (!requirementsStated) {
    flags.add('no_requirements_stated');
  }
  if (
    requirementsStated &&
    requiredItems.length === 0 &&
    !explicitNoExperience &&
    !explicitNoEducation
  ) {
    flags.add('preferred_only');
  }

  const itemConfidences = [
    ...[...requiredItems, ...preferredItems].map((item) => item.confidence),
    ...experienceMatches.map((match) => match.confidence),
  ];
  if (explicitNoExperience || explicitNoEducation) {
    itemConfidences.push(EXPLICIT_NONE_CONFIDENCE);
  }
  const confidence =
    itemConfidences.length === 0 ? null : Math.max(...itemConfidences);

  return {
    requirementsStated,
    entryLevel,
    entryLevelConfidence: entryLevel ? ENTRY_LEVEL_CONFIDENCE : 0,
    experienceRequired,
    experienceMinYears,
    experienceMaxYears,
    educationLevel: education,
    educationRequired,
    licenseRequired,
    licenseCodes: [...licenseCodesSet].sort(),
    languages,
    certifications: [...certifications],
    requiredItems,
    preferredItems,
    evidence,
    method: 'rule',
    confidence,
    flags: [...flags].sort(),
  };
}
