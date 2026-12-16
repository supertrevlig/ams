import { displayLinks } from '../url.ts';
import type { ParsedQuery } from './parse.ts';
import type { AdResult, Hint, ResolvedSkill } from './query.ts';

// A hint below this cosine score is too weak to show at all. Between
// HINT_MIN_SCORE and HINT_STRONG_SCORE it must also agree with at least
// HINT_MIN_MATCHES results; generic queries otherwise point at an arbitrary
// narrow concept ("kock restaurang" once matched "Kocksteward, fartyg").
export const HINT_MIN_SCORE = 0.55;
export const HINT_STRONG_SCORE = 0.65;
export const HINT_MIN_MATCHES = 2;

export interface SearchResult {
  raw: string;
  parsed: ParsedQuery;
  candidates: number;
  limit: number;
  offset: number;
  results: AdResult[];
  hint: Hint | null;
  timings: { model_ms: number; embed_ms: number; query_ms: number };
  device: 'cuda' | 'cpu';
  includeExpired: boolean;
  dedupe: boolean;
  includeUnknownLocation: boolean;
  minScore: number | null;
  skills: ResolvedSkill[];
  entryLevel: boolean;
  maxExperience: number | null;
  includeUnknownRequirements: boolean;
}

export interface TextOptions {
  explain: boolean;
}

const numbers = new Intl.NumberFormat('en-US');

function duration(ms: number): string {
  if (ms >= 1_000) {
    return `${(ms / 1_000).toFixed(1)} s`;
  }
  return `${ms} ms`;
}

export function truncateSnippet(value: string | null, max = 180): string | null {
  if (value === null) {
    return null;
  }
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '') {
    return null;
  }
  if (text.length <= max) {
    return text;
  }
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  const kept = (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[,;:.!?-]+$/, '');
  return `${kept}…`;
}

function location(result: AdResult): string {
  const base = result.municipality ?? result.region ?? 'Plats saknas';
  if (result.address_count > 1) {
    return `${base} +${result.address_count - 1}`;
  }
  return base;
}

function parsedLine(result: SearchResult): string {
  const parts: string[] = [];
  if (result.parsed.semantic !== '') {
    parts.push(`text="${result.parsed.semantic}"`);
  }
  if (result.parsed.location !== null) {
    const kind = result.parsed.location.kind === 'municipality' ? 'kommun' : 'region';
    parts.push(`location=${result.parsed.location.name} (${kind})`);
  }
  if (!result.includeExpired) {
    parts.push('live');
  }
  if (result.dedupe) {
    parts.push('deduped');
  }
  if (result.includeUnknownLocation) {
    parts.push('unknown location included');
  }
  if (result.minScore !== null) {
    parts.push(`min-score ${result.minScore}`);
  }
  if (result.skills.length > 0) {
    parts.push(`skills=${result.skills.map((skill) => skill.label).join(', ')}`);
  }
  if (result.entryLevel) {
    parts.push('entry-level');
  }
  if (result.maxExperience !== null) {
    parts.push(`max-experience ${result.maxExperience}`);
  }
  if (result.includeUnknownRequirements) {
    parts.push('unknown requirements included');
  }
  return parts.join(' · ');
}

function hintLine(result: SearchResult, explain: boolean): string | null {
  const hint = result.hint;
  if (hint === null) {
    return explain ? 'hint     -' : null;
  }
  if (!explain && result.offset > 0) {
    return null;
  }
  if (!explain) {
    if (hint.score < HINT_MIN_SCORE) {
      return null;
    }
    if (hint.score < HINT_STRONG_SCORE) {
      const matches = result.results.filter(
        (row) => row.occupation?.concept_id === hint.concept_id,
      ).length;
      if (matches < HINT_MIN_MATCHES) {
        return null;
      }
    }
  }
  const ssyk = hint.ssyk_lvl4 === null ? '' : ` (SSYK ${hint.ssyk_lvl4})`;
  const score = explain ? ` · ${hint.score.toFixed(2)}` : '';
  return `hint     ${hint.name}${ssyk}${score}`;
}

function renderResult(result: AdResult, explain: boolean): string[] {
  const lines: string[] = [];
  const score = explain && result.score !== null ? `  ${result.score.toFixed(3)}` : '';
  lines.push(` ${String(result.rank).padStart(2)}${score}  ${result.headline ?? '(ingen rubrik)'}`);

  const details = [result.employer_name ?? 'Okänd arbetsgivare', location(result)];
  if (result.employment_type !== null && result.employment_type !== '') {
    details.push(result.employment_type);
  }
  lines.push(`    ${details.join(' · ')}`);

  const dates: string[] = [];
  if (result.date_posted !== null) {
    dates.push(`Publicerad ${result.date_posted}`);
  }
  if (result.deadline !== null) {
    dates.push(`Sista ansökan ${result.deadline}`);
  }
  if (dates.length > 0) {
    lines.push(`    ${dates.join(' · ')}`);
  }

  const links = displayLinks(result.url, result.application_url);
  if (links.apply !== null) {
    lines.push(`    apply  ${links.apply}`);
  }
  if (links.ad !== null) {
    lines.push(`    ad     ${links.ad}`);
  }
  lines.push(`    id     ${result.ad_id}`);

  const snippet = truncateSnippet(result.snippet);
  if (snippet !== null) {
    lines.push(`    ${snippet}`);
  }
  return lines;
}

export function renderUrls(results: readonly AdResult[]): string {
  const urls: string[] = [];
  for (const result of results) {
    const links = displayLinks(result.url, result.application_url);
    const url = links.apply ?? links.ad;
    if (url !== null) {
      urls.push(url);
    }
  }
  return urls.join('\n');
}

export function renderText(result: SearchResult, options: TextOptions): string {
  const lines: string[] = [
    `query    ${result.raw}`,
    `parsed   ${parsedLine(result)}`,
  ];

  const hint = hintLine(result, options.explain);
  if (hint !== null) {
    lines.push(hint);
  }

  if (options.explain) {
    lines.push(`model    Xenova/bge-m3 · 1024d · ${result.device}`);
    lines.push(
      `timing   model ${duration(result.timings.model_ms)} · embed ${duration(result.timings.embed_ms)} · query ${duration(result.timings.query_ms)}`,
    );
  }

  lines.push('');
  const start = result.offset + 1;
  const end = result.offset + result.results.length;
  const shown =
    result.results.length === 0
      ? '0 shown'
      : start === end
        ? `${start} shown`
        : `${start}–${end} shown`;
  lines.push(`${numbers.format(result.candidates)} candidates · ${shown}`);

  if (result.results.length === 0) {
    lines.push('no results');
    return lines.join('\n');
  }

  for (const row of result.results) {
    lines.push('');
    lines.push(...renderResult(row, options.explain));
  }
  return lines.join('\n');
}

export function renderJson(result: SearchResult): string {
  const payload = {
    query: {
      raw: result.raw,
      semantic: result.parsed.semantic,
      location:
        result.parsed.location === null
          ? null
          : {
              kind: result.parsed.location.kind,
              name: result.parsed.location.name,
              region: result.parsed.location.region,
            },
      live: !result.includeExpired,
      deduped: result.dedupe,
      includeUnknownLocation: result.includeUnknownLocation,
      minScore: result.minScore,
      skills: result.skills.map((skill) => ({
        input: skill.input,
        concept_id: skill.concept_id,
        label: skill.label,
      })),
      entryLevel: result.entryLevel,
      maxExperience: result.maxExperience,
      includeUnknownRequirements: result.includeUnknownRequirements,
      limit: result.limit,
      offset: result.offset,
    },
    candidates: result.candidates,
    hint:
      result.hint === null
        ? null
        : {
            concept_id: result.hint.concept_id,
            name: result.hint.name,
            ssyk_lvl4: result.hint.ssyk_lvl4,
            score: result.hint.score,
          },
    timings: result.timings,
    results: result.results.map((row) => ({
      rank: row.rank,
      score: row.score,
      ad_id: row.ad_id,
      headline: row.headline,
      employer_name: row.employer_name,
      municipality: row.municipality,
      region: row.region,
      occupation: row.occupation,
      employment_type: row.employment_type,
      date_posted: row.date_posted,
      deadline: row.deadline,
      url: row.url,
      application_url: row.application_url,
      snippet: truncateSnippet(row.snippet),
    })),
  };
  return JSON.stringify(payload, null, 2);
}
