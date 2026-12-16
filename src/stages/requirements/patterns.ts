export type SectionKind = 'required' | 'preferred';
export type RequirementCategory =
  | 'experience'
  | 'education'
  | 'credential'
  | 'license'
  | 'language'
  | 'certification';
export type EducationLevel =
  | 'none'
  | 'primary'
  | 'secondary'
  | 'postsecondary'
  | 'degree';

export interface HeadingMatch {
  kind: SectionKind;
  heading: string;
  rest: string;
}

/**
 * Lowercase, fold diacritics and keep the punctuation that carries meaning in
 * requirements: ranges (3-5), plus (3+) and alternatives (svenska/engelska).
 */
export function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[–—−]/g, '-')
    .replace(/[^a-z0-9+/ -]+/g, ' ')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s*\/\s*/g, '/')
    .replace(/\s*\+\s*/g, '+')
    .trim()
    .replace(/\s+/g, ' ');
}

const HEADINGS: Array<{ phrase: string; kind: SectionKind }> = [
  { phrase: 'krav', kind: 'required' },
  { phrase: 'kvalifikationer', kind: 'required' },
  { phrase: 'kvalifikation', kind: 'required' },
  { phrase: 'din profil', kind: 'required' },
  { phrase: 'vi soker', kind: 'required' },
  { phrase: 'du har', kind: 'required' },
  { phrase: 'du ar', kind: 'required' },
  { phrase: 'om dig', kind: 'required' },
  { phrase: 'erfarenhet', kind: 'required' },
  { phrase: 'utbildning', kind: 'required' },
  { phrase: 'requirements', kind: 'required' },
  { phrase: 'must have', kind: 'required' },
  { phrase: 'about you', kind: 'required' },
  { phrase: 'your profile', kind: 'required' },
  { phrase: 'qualifications', kind: 'required' },
  { phrase: 'what you bring', kind: 'required' },
  { phrase: 'meriterande', kind: 'preferred' },
  { phrase: 'onskvart', kind: 'preferred' },
  { phrase: 'onskvard', kind: 'preferred' },
  { phrase: 'det ar ett plus', kind: 'preferred' },
  { phrase: 'nice to have', kind: 'preferred' },
  { phrase: 'preferred', kind: 'preferred' },
  { phrase: 'bonus', kind: 'preferred' },
];

function headingKind(folded: string): SectionKind | null {
  for (const entry of HEADINGS) {
    if (folded === entry.phrase) {
      return entry.kind;
    }
  }
  return null;
}

export function classifyHeading(line: string): HeadingMatch | null {
  const colon = line.indexOf(':');
  if (colon !== -1) {
    const head = line.slice(0, colon).trim();
    const kind = headingKind(foldText(head));
    if (kind !== null) {
      return { kind, heading: head, rest: line.slice(colon + 1).trim() };
    }
  }
  const folded = foldText(line);
  if (folded.length > 80) {
    return null;
  }
  const kind = headingKind(folded);
  return kind === null ? null : { kind, heading: line.trim(), rest: '' };
}

export const REQUIRED_CUES =
  /\b(krav|kravs|maste|ska ha|forutsatter|erfordras|behover|required|must have)\b/;
export const PREFERRED_CUES =
  /\b(meriterande|onskvart|onskvard|helst|garna|plus|bonus|nice to have|preferred)\b/;

export const NO_EXPERIENCE_PATTERNS = [
  /\bingen\s+(?:relevant\s+)?erfarenhet\b(?!\s+(?:av|inom|fran)\b)/,
  /\butan\s+(?:relevant\s+)?erfarenhet\b(?!\s+(?:av|inom|fran)\b)/,
  /\berfarenhet\s+ar\s+(?:inte|inget)\s+krav\b/,
  /\berfarenhet\b.*\bdet\s+ar\s+(?:inte|inget)\s+krav\b/,
  /\bbehover\s+inte\s+(?:ha\s+)?erfarenhet\b/,
  /\berfarenhet\s+kravs\s+inte\b/,
  /\binga\s+krav\s+pa\s+erfarenhet\b/,
  /\bno\s+(?:prior\s+)?experience\b/,
  /\bwithout\s+(?:prior\s+)?experience\b/,
  /\bexperience\s+(?:is\s+)?not\s+required\b/,
];

export const EXPERIENCE_RANGE =
  /\b(\d{1,2})\s*-\s*(\d{1,2})\s*(?:ars?|years?|yrs?)\b/;
export const EXPERIENCE_MIN =
  /\bminst\s*(\d{1,2})\s*(?:ars?|years?|yrs?)\b/;
export const EXPERIENCE_PLUS =
  /\b(\d{1,2})\s*\+\s*(?:ars?|years?|yrs?)\b/;
export const EXPERIENCE_YEARS =
  /\b(\d{1,2})\s*(?:ars?|years?|yrs?)\s+(?:of\s+)?(?:erfarenhet|experience)\b/;
export const EXPERIENCE_MENTION = /\b(?:erfarenhet|erfaren|experience|experienced)\b/;
export const EXPERIENCE_ADJECTIVE = /\b(?:erfaren|experienced)\b/;

export const COMPENSATION_CONTEXT =
  /\b(?:ingangslon\w*|lon\w*|salar\w*|ersattning\w*|forman\w*|ob\w*|tillagg\w*)\b/;

// Words ending in examen/utbildning/legitimation are specific credentials,
// not generic education levels.
export const CREDENTIAL_TOKEN = /\b[a-z0-9]+(?:examen|utbildning|legitimation)\b/g;

export const NO_EDUCATION_PATTERNS = [
  /\bingen\s+utbildning\b/,
  /\butan\s+utbildning\b/,
  /\butbildning\s+ar\s+(?:inte|inget)\s+krav\b/,
  /\binga\s+krav\s+pa\s+utbildning\b/,
  /\bno\s+(?:formal\s+)?education\b/,
  /\beducation\s+(?:is\s+)?not\s+required\b/,
  /\bno\s+degree\b/,
];

export const EDUCATION_PATTERNS: Array<{
  level: EducationLevel;
  pattern: RegExp;
}> = [
  {
    level: 'degree',
    pattern:
      /\b(?![a-z0-9]*gymnasie[a-z0-9]*examen\b)(?:[a-z0-9]*examen|civilingenjor|universitet|hogskol\w*|bachelor|master|degree|university)\b/,
  },
  {
    level: 'postsecondary',
    pattern: /\b(?:yrkeshogskol\w*|eftergymnasial\w*)\b/,
  },
  {
    level: 'secondary',
    pattern: /\b(?:gymnasie\w*|gymnasial\w*|gymnasium|high school)\b/,
  },
  {
    level: 'primary',
    pattern: /\b(?:grundskol\w*|folkskol\w*|primary school)\b/,
  },
];

export const TRAINING_OFFERED_PATTERNS = [
  /\bvi\s+(?:erbjuder|ger|tillhandahaller)\b.*\w*utbildning\b/,
  /\butbildning\s+(?:ingar|erbjuds)\b/,
  /\bintern\s+utbildning\b/,
  /\bvi\s+utbildar\b/,
  /\bwe\s+(?:offer|provide)\b.*\btraining\b/,
];

export const JUNIOR_PATTERNS = [
  /\bjunior\b/,
  /\bnyexaminerad\b/,
  /\btrainee\b/,
];

export const LICENSE_CODES = new Set([
  'a',
  'a1',
  'a2',
  'am',
  'b',
  'be',
  'c',
  'ce',
  'd',
  'de',
  'd1',
  'd1e',
]);

export const LICENSE_MENTION =
  /\b(?:korkort|driver\s+(?:s\s+)?licen[cs]e|drivers\s+licen[cs]e|driving\s+licen[cs]e)\b/;
export const LICENSE_PREFIX = /\b([a-z]{1,2})-korkort\b/;

export const CERTIFICATION_PATTERNS: Array<{ value: string; pattern: RegExp }> = [
  { value: 'truckkort', pattern: /\btruckkort\b/ },
  { value: 'svetslicens', pattern: /\bsvetslicens\b/ },
  { value: 'legitimation', pattern: /\blegitimation\b/ },
  { value: 'certifiering', pattern: /\bcertifiering\b/ },
  { value: 'certifikat', pattern: /\bcertifikat\b/ },
];

export const LANGUAGE_CUE =
  /\b(sprak|talar|skriftlig|flytande|kunskaper|beharskar|kravs|meriterande|language|speak|fluent)\b/;

export const LANGUAGES: Array<{ code: string; name: string; pattern: RegExp }> = [
  { code: 'sv', name: 'svenska', pattern: /\b(?:svenska|swedish)\b/ },
  { code: 'en', name: 'engelska', pattern: /\b(?:engelska|english)\b/ },
  { code: 'no', name: 'norska', pattern: /\b(?:norska|norwegian)\b/ },
  { code: 'da', name: 'danska', pattern: /\b(?:danska|danish)\b/ },
  { code: 'fi', name: 'finska', pattern: /\b(?:finska|finnish)\b/ },
  { code: 'de', name: 'tyska', pattern: /\b(?:tyska|german)\b/ },
  { code: 'fr', name: 'franska', pattern: /\b(?:franska|french)\b/ },
  { code: 'es', name: 'spanska', pattern: /\b(?:spanska|spanish)\b/ },
  { code: 'ar', name: 'arabiska', pattern: /\b(?:arabiska|arabic)\b/ },
  { code: 'pl', name: 'polska', pattern: /\b(?:polska|polish)\b/ },
];

export const LANGUAGE_LEVEL = {
  fluent: /\b(?:flytande|fluent)\b/,
  native: /\b(?:modersmal|native)\b/,
  basic: /\b(?:grundlaggande|basic)\b/,
} as const;
