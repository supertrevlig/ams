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
  { phrase: 'vi soker dig som', kind: 'required' },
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
  { phrase: 'det ar meriterande om du', kind: 'preferred' },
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

const REQUIRED_HEADING_PREFIXES = [
  'vi soker dig som',
  'vi soker dig',
  'vi soker',
  'du har',
  'du ar',
  'din profil',
  'dina kvalifikationer',
  'kravet ar',
];

const PREFERRED_HEADING_PREFIXES = [
  'det ar meriterande om du',
  'det ar ocksa meriterande om du',
  'det ar extra meriterande om du',
  'ar extra meriterande om du',
  'extra meriterande om du',
  'meriterande om du',
  'onskvart om du',
  'det ar ett plus om du',
  'det ar en bonus om du',
];

function headingPrefix(folded: string): SectionKind | null {
  for (const prefix of PREFERRED_HEADING_PREFIXES) {
    if (folded === prefix || folded.startsWith(`${prefix} `)) {
      return 'preferred';
    }
  }
  for (const prefix of REQUIRED_HEADING_PREFIXES) {
    if (folded === prefix || folded.startsWith(`${prefix} `)) {
      return 'required';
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
  const trimmed = line.trim();
  if (trimmed.endsWith(':')) {
    const head = trimmed.slice(0, -1).trim();
    const kind = headingPrefix(foldText(head));
    if (kind !== null) {
      return { kind, heading: head, rest: '' };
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
  /\b(krav|kravs|kravet|kraver|maste|ska ha|forutsatter|erfordras|behover|required|must have)\b/;
export const PREFERRED_CUES =
  /\b(meriterande|meriterat|meriterar|merit|merits|meriting|meritorious|onskvart|onskvard|helst|garna|plus|bonus|dessutom|advantage|valued|appreciated|positivt|nice to have|preferred)\b/;

// A neutral sentence about benefits is not a requirement.
export const BENEFIT_CONTEXT =
  /\b(?:vi erbjuder|du far|du erbjuds|mojlighet(?:er)? (?:till|att)|tillgang till|kostnadsfri|forman|hos oss|arbetsplatsen|vidareutbildning|kompetensutveckling|karriar|studiematerial|studier|hogskoleprovet)\b/;

// Applicant-directed wording. Used to accept a generic mention in a neutral
// sentence without accepting employer descriptions.
export const APPLICANT_CONTEXT =
  /\b(?:du har|du ar|du ska ha|du behover ha|dig som har|dig som ar|vi soker dig som|vi soker|soker dig som|din profil|dina kvalifikationer|krav|kravs|kravet|maste|forutsatter|meriterande|you have|you are|you must|we are looking|we seek|must have|proven|significant|solid|hands-on|enrolled|several|flera|nagra|ett par)\b/;

// Company presentation text. Numeric years here are company history, not a
// candidate requirement.
export const EMPLOYER_CONTEXT =
  /\b(?:om foretaget|om oss|foretaget|koncernen|bolaget|arbetsgivaren|vi ar ett|vi ar en|grundades|sedan \d{4}|bemannings|rekryteringsforetag)\b/;

export const NO_EXPERIENCE_PATTERNS = [
  /\bingen\s+(?:tidigare\s+|relevant\s+|sarskild\s+|specifik\s+)?(?:erfarenhet(?:er)?|forkunskaper)\b/,
  /\binga\s+(?:tidigare\s+|relevanta\s+)?(?:erfarenheter|forkunskaper)\b/,
  /\butan\s+(?:tidigare\s+|relevant\s+)?(?:erfarenhet(?:er)?|forkunskaper)\b/,
  /\b[a-z0-9]*erfarenhet(?:er)?\s+ar\s+(?:inte|inget)\s+(?:ett\s+)?(?:krav|maste)\b/,
  /\b(?:det\s+)?ar\s+(?:inte|inget)\s+(?:ett\s+)?krav\s+(?:pa|med)\s+(?:tidigare\s+)?erfarenhet\b/,
  /\binget\s+krav\s+(?:pa|med)\s+(?:tidigare\s+)?erfarenhet(?:er)?\b/,
  /\b(?:du\s+)?behover\s+(?:inte|ej)\s+(?:ha\s+)?(?:nagon\s+)?(?:tidigare\s+)?erfarenhet(?:er)?\b/,
  /\b(?:du\s+)?behover\s+ingen\s+(?:tidigare\s+)?erfarenhet\b/,
  /\b(?:du\s+)?behover\s+inte\s+(?:ha\s+)?(?:jobbat|arbetat)\b/,
  /\berfarenhet(?:er)?\s+kravs\s+inte\b/,
  /\b[a-z0-9]*erfarenhet(?:er)?\b[^.!?]{0,50}\b(?:inte|inget|ej)\s+(?:ett\s+)?(?:krav|maste)\b/,
  /\b(?:previous|prior)\s+experience\b[^.!?]{0,60}\b(?:not|isn't)\s+required\b/,
  /\bexperience\b[^.!?]{0,60}\b(?:not|isn't)\s+required\b/,
  /\ball\s+(?:backgrounds\s+and\s+)?experience\s+levels\b/,
  /\berfarenhet\b[^.!?]{0,80}\b(?:eller|och)\b[^.!?]{0,40}\b(?:vill|lara|intresse)\b/,
  /\bmeriterande\b.*\b(?:inte|inget)\s+(?:ett\s+)?(?:krav|maste)\b/,
  /\b(?:inte|inget)\s+(?:ett\s+)?(?:krav|maste)\b.*\bmeriterande\b/,
  /\binga\s+krav\b/,
  /\berfarenhet\s+eller\s+vilja\s+att\s+lara\b/,
  /\bvalkomnar\s+alla\s+erfarenhetsnivaer\b/,
  /\bno\s+(?:prior\s+)?experience\s+(?:is\s+)?(?:needed|required|necessary)\b/,
  /\bno\s+requirements?\s+(?:for|on)\s+(?:previous\s+)?experience\b/,
  /\bwithout\s+(?:prior\s+)?experience\b/,
  /\bexperience\s+(?:is\s+)?not\s+(?:a\s+)?requirement\b/,
];

export const EXPERIENCE_RANGE =
  /\b(\d{1,2})\s*-\s*(\d{1,2})\s*(?:ars?|years?|yrs?)\b/;
export const EXPERIENCE_MIN =
  /\bminst\s*(\d{1,2})\s*(?:ars?|years?|yrs?)\b/;
export const EXPERIENCE_PLUS =
  /\b(\d{1,2})\s*\+\s*(?:ars?|years?|yrs?)\b/;
export const EXPERIENCE_YEARS =
  /\b(\d{1,2})\s*(?:ars?|years?|yrs?)\s+(?:of\s+)?(?:erfarenhet|experience)\b/;
export const EXPERIENCE_MENTION = /\b(?:[a-z0-9]*erfarenhet|erfaren|experience|experienced)\b/;
export const EXPERIENCE_VAGUE =
  /\b(?:several|flera|nagra|ett par)\s+(?:ars?|years?)\b/;
export const EXPERIENCE_ADJECTIVE = /\b(?:erfaren|experienced)\b/;

export const COMPENSATION_CONTEXT =
  /\b(?:ingangslon\w*|lon\w*|salar\w*|ersattning\w*|forman\w*|ob\w*|tillagg\w*)\b/;

// Specific credentials, as opposed to generic words like "utbildning" or
// "vidareutbildning" that often describe an offered benefit.
export const CREDENTIAL_TOKEN = /\b[a-z0-9]+(?:examen|legitimation)\b/g;
export const NAMED_EDUCATION_TOKEN =
  /\b(?:gymnasie|hogskole|universitets|yrkes|underskoterske|kock|sjukskoterske|specialist|akademisk|eftergymnasial)[a-z0-9]*utbildning\b/g;
export const GENERIC_EDUCATION = /\butbildning\b/;

// Strong degree wording is accepted without an applicant cue in neutral text.
export const STRONG_EDUCATION =
  /\b(?:[a-z0-9]*examen|phd|doctorate|degree|graduate|kandidatexamen|masterexamen|magisterexamen|civilingenjor|akademisk)\b/;

export const NO_EDUCATION_PATTERNS = [
  /\bingen\s+(?:sarskild\s+)?[a-z0-9]*utbildning\b/,
  /\butan\s+utbildning\b/,
  /\butbildning\s+ar\s+(?:inte|inget)\s+krav\b/,
  /\binga\s+krav\s+pa\s+utbildning\b/,
  /\b(?:du\s+)?behover\s+(?:inte|ej)\s+vara\s+utbildad\b/,
  /\bar\s+du\s+inte\s+utbildad\b/,
  /\b(?:det\s+)?ar\s+(?:inte|inget)\s+(?:ett\s+)?krav\s+(?:pa|med)\s+utbildning\b/,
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
      /\b(?![a-z0-9]*gymnasie[a-z0-9]*examen\b)(?:[a-z0-9]*examen|civilingenjor|universitet|hogskoleutbildning|hogskolestudier|akademisk|bachelor|master|degree|university|graduate)\b/,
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
  /\butbildning\s+(?:ingar|erbjuds|ges)\b/,
  /\bintern\s+utbildning\b/,
  /\bvi\s+utbildar\b/,
  /\bvi\s+(?:lar|lar upp)\s+dig\b/,
  /\bvi\s+ger\s+dig\s+utbildning\b/,
  /\bfull\s+utbildning\b/,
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
export const LICENSE_CODES_MENTION =
  /\bbehorigheterna?\s+((?:[a-e]{1,2})(?:\s*(?:,|och)\s*[a-e]{1,2})*)\b/;

export const CERTIFICATION_PATTERNS: Array<{ value: string; pattern: RegExp }> = [
  { value: 'truckkort', pattern: /\btruckkort\b/ },
  { value: 'svetslicens', pattern: /\bsvetslicens\b/ },
  { value: 'legitimation', pattern: /\blegitimation\b|\blegitimerad\b/ },
  { value: 'behorighet', pattern: /\bbehorighet\b/ },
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
