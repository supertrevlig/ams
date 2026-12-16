import { parseArgs } from 'node:util';
import type { DuckDBConnection } from '@duckdb/node-api';

export type LocationKind = 'municipality' | 'region';

export interface LocationEntry {
  kind: LocationKind;
  name: string;
  region: string | null;
}

export interface Gazetteer {
  byKey: Map<string, LocationEntry>;
  maxTokens: number;
}

export interface GazetteerInput {
  municipalities: Array<{ name: string; region: string | null }>;
  regions: string[];
}

export interface SearchOptions {
  query: string;
  limit: number;
  offset: number;
  json: boolean;
  urls: boolean;
  explain: boolean;
  location: { kind: 'auto' | LocationKind; name: string } | null;
  includeExpired: boolean;
  includeUnknownLocation: boolean;
  dedupe: boolean;
  minScore: number | null;
  skills: string[];
  entryLevel: boolean;
  maxExperience: number | null;
  includeUnknownRequirements: boolean;
}

export interface ParsedQuery {
  raw: string;
  semantic: string;
  location: LocationEntry | null;
  textLocations: LocationEntry[];
}

export type SearchArgs = { help: true } | { help: false; options: SearchOptions };

export class SearchUsageError extends Error {}

// English exonyms and common abbreviations. Accent-free forms are handled by
// folding, so only names that differ from the Swedish spelling belong here.
const MUNICIPALITY_ALIASES: Record<string, string> = {
  gothenburg: 'Göteborg',
  gbg: 'Göteborg',
  sthlm: 'Stockholm',
  sthml: 'Stockholm',
};

const EDGE_WORDS = new Set([
  'i',
  'in',
  'pa',
  'at',
  'vid',
  'near',
  'runt',
  'kring',
  'inom',
  'fran',
  'from',
  'till',
  'to',
  'och',
  'and',
  'eller',
  'or',
]);

interface Token {
  text: string;
  fold: string;
}

interface Match {
  start: number;
  length: number;
  entry: LocationEntry;
}

export function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(value: string): Token[] {
  return Array.from(value.matchAll(/[\p{L}\p{N}]+/gu), (match) => ({
    text: match[0],
    fold: foldText(match[0]),
  }));
}

export function buildGazetteer(input: GazetteerInput): Gazetteer {
  const byKey = new Map<string, LocationEntry>();
  const municipalities = new Map<string, LocationEntry>();

  for (const row of input.municipalities) {
    const name = row.name.trim();
    if (name === '') {
      continue;
    }
    const region = row.region?.trim() ?? '';
    const entry: LocationEntry = {
      kind: 'municipality',
      name,
      region: region === '' ? null : region,
    };
    const key = foldText(name);
    if (!byKey.has(key)) {
      byKey.set(key, entry);
      municipalities.set(key, entry);
    }
  }

  const regions = new Map<string, LocationEntry>();
  for (const raw of input.regions) {
    const name = raw.trim();
    if (name === '') {
      continue;
    }
    const entry: LocationEntry = { kind: 'region', name, region: null };
    const key = foldText(name);
    if (!byKey.has(key)) {
      byKey.set(key, entry);
    }
    if (!regions.has(key)) {
      regions.set(key, entry);
    }
  }

  for (const [alias, target] of Object.entries(MUNICIPALITY_ALIASES)) {
    const entry = municipalities.get(foldText(target));
    if (entry !== undefined && !byKey.has(alias)) {
      byKey.set(alias, entry);
    }
  }

  // "Skåne län" is typed "Skåne"; "Västra Götalands län" is typed
  // "Västra Götaland". The bare form must not shadow a municipality, so
  // Uppsala stays a municipality and only "Uppsala län" selects the region.
  for (const [key, entry] of regions) {
    if (!key.endsWith(' lan')) {
      continue;
    }
    const base = key.slice(0, -' lan'.length);
    const aliases = base.endsWith('s') ? [base, base.slice(0, -1)] : [base];
    for (const alias of aliases) {
      if (alias.length >= 3 && !byKey.has(alias)) {
        byKey.set(alias, entry);
      }
    }
  }

  let maxTokens = 1;
  for (const key of byKey.keys()) {
    maxTokens = Math.max(maxTokens, key.split(' ').length);
  }
  return { byKey, maxTokens };
}

export function loadGazetteer(connection: DuckDBConnection): Promise<Gazetteer> {
  return loadGazetteerRows(connection).then(buildGazetteer);
}

async function loadGazetteerRows(connection: DuckDBConnection): Promise<GazetteerInput> {
  const municipalityReader = await connection.runAndReadAll(`
    SELECT a.municipality, a.region, count(*) AS n
    FROM (SELECT unnest(workplace_addresses) AS a FROM ads) t
    WHERE a.municipality IS NOT NULL AND trim(a.municipality) <> ''
    GROUP BY 1, 2
    ORDER BY 3 DESC, 1, 2
  `);
  const seen = new Set<string>();
  const municipalities: GazetteerInput['municipalities'] = [];
  for (const [municipality, region] of municipalityReader.getRows()) {
    const name = String(municipality);
    if (seen.has(name)) {
      continue;
    }
    seen.add(name);
    municipalities.push({
      name,
      region: region === null ? null : String(region),
    });
  }

  const regionReader = await connection.runAndReadAll(`
    SELECT DISTINCT a.region
    FROM (SELECT unnest(workplace_addresses) AS a FROM ads) t
    WHERE a.region IS NOT NULL AND trim(a.region) <> ''
    ORDER BY 1
  `);
  const regions = regionReader.getRows().map(([region]) => String(region));
  return { municipalities, regions };
}

function suggestions(gazetteer: Gazetteer, folded: string): string[] {
  if (folded.length < 3) {
    return [];
  }
  const names: string[] = [];
  for (const [key, entry] of gazetteer.byKey) {
    if (key.includes(folded) || folded.includes(key)) {
      if (!names.includes(entry.name)) {
        names.push(entry.name);
      }
      if (names.length === 3) {
        break;
      }
    }
  }
  return names;
}

export function resolveLocation(
  gazetteer: Gazetteer,
  raw: string,
  kind: 'auto' | LocationKind,
): LocationEntry {
  const key = foldText(raw);
  const entry = gazetteer.byKey.get(key);
  if (entry === undefined) {
    const hints = suggestions(gazetteer, key);
    const suffix = hints.length === 0 ? '' : ` (try: ${hints.join(', ')})`;
    throw new SearchUsageError(`unknown location: "${raw}"${suffix}`);
  }
  if (kind !== 'auto' && entry.kind !== kind) {
    const actual = entry.kind === 'municipality' ? 'municipality' : 'region';
    const flag = entry.kind === 'municipality' ? '--municipality' : '--region';
    throw new SearchUsageError(`"${raw}" is a ${actual}; use ${flag} ${raw}`);
  }
  return entry;
}

function matches(
  tokens: Token[],
  gazetteer: Gazetteer,
): Match[] {
  const found: Match[] = [];
  let index = 0;
  while (index < tokens.length) {
    let match: Match | null = null;
    const max = Math.min(gazetteer.maxTokens, tokens.length - index);
    for (let length = max; length >= 1; length--) {
      const key = tokens
        .slice(index, index + length)
        .map((token) => token.fold)
        .join(' ');
      const entry = gazetteer.byKey.get(key);
      if (entry !== undefined) {
        match = { start: index, length, entry };
        break;
      }
    }
    if (match === null) {
      index += 1;
      continue;
    }
    found.push(match);
    index += match.length;
  }
  return found;
}

function cleanSemantic(tokens: Token[]): string {
  const kept = tokens.map((token) => token.text);
  while (kept.length > 0) {
    const first = tokenize(kept[0])[0];
    if (first === undefined) {
      kept.shift();
      continue;
    }
    if (!EDGE_WORDS.has(first.fold)) {
      break;
    }
    kept.shift();
  }
  while (kept.length > 0) {
    const last = tokenize(kept[kept.length - 1])[0];
    if (last === undefined) {
      kept.pop();
      continue;
    }
    if (!EDGE_WORDS.has(last.fold)) {
      break;
    }
    kept.pop();
  }
  return kept.join(' ');
}

export function parseQuery(
  raw: string,
  gazetteer: Gazetteer,
  explicit: SearchOptions['location'],
): ParsedQuery {
  const tokens = tokenize(raw);
  const matched = matches(tokens, gazetteer);
  const removed = new Set<number>();
  for (const match of matched) {
    for (let offset = 0; offset < match.length; offset++) {
      removed.add(match.start + offset);
    }
  }

  const textLocations: LocationEntry[] = [];
  for (const match of matched) {
    if (!textLocations.some((entry) => entry.kind === match.entry.kind && entry.name === match.entry.name)) {
      textLocations.push(match.entry);
    }
  }

  const semantic =
    matched.length === 0
      ? raw.trim()
      : cleanSemantic(tokens.filter((_, index) => !removed.has(index)));

  const location =
    explicit === null
      ? (textLocations[0] ?? null)
      : resolveLocation(gazetteer, explicit.name, explicit.kind);

  return {
    raw,
    semantic,
    location,
    textLocations,
  };
}

function parsePositiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new SearchUsageError(`invalid ${flag}: ${value} (expected a positive integer)`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new SearchUsageError(
      `invalid ${flag}: ${value} (expected a non-negative integer)`,
    );
  }
  return parsed;
}

function parseScore(value: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new SearchUsageError(`invalid --min-score: ${value} (expected a number from 0 to 1)`);
  }
  return parsed;
}

export function parseSearchArgs(argv: string[]): SearchArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        limit: { type: 'string' },
        offset: { type: 'string' },
        json: { type: 'boolean', default: false },
        urls: { type: 'boolean', default: false },
        explain: { type: 'boolean', default: false },
        location: { type: 'string' },
        municipality: { type: 'string' },
        region: { type: 'string' },
        'include-expired': { type: 'boolean', default: false },
        'include-unknown-location': { type: 'boolean', default: false },
        'no-dedupe': { type: 'boolean', default: false },
        'min-score': { type: 'string' },
        skill: { type: 'string', multiple: true },
        'entry-level': { type: 'boolean', default: false },
        'max-experience': { type: 'string' },
        'include-unknown-requirements': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new SearchUsageError(error instanceof Error ? error.message : String(error));
  }

  if (parsed.values.help === true) {
    return { help: true };
  }

  if (parsed.values.urls === true && parsed.values.json === true) {
    throw new SearchUsageError('--urls cannot be combined with --json');
  }
  if (parsed.values.urls === true && parsed.values.explain === true) {
    throw new SearchUsageError('--urls cannot be combined with --explain');
  }

  if (parsed.positionals.length !== 1) {
    throw new SearchUsageError('expected exactly one query');
  }
  const query = parsed.positionals[0].trim();
  if (query === '') {
    throw new SearchUsageError('query is empty');
  }

  const skills = (parsed.values.skill ?? []).map((skill) => skill.trim());
  if (skills.some((skill) => skill === '')) {
    throw new SearchUsageError('--skill name is empty');
  }

  const entryLevel = parsed.values['entry-level'] === true;
  const maxExperience =
    parsed.values['max-experience'] === undefined
      ? null
      : parseNonNegativeInteger(
          parsed.values['max-experience'],
          '--max-experience',
        );
  const includeUnknownRequirements =
    parsed.values['include-unknown-requirements'] === true;
  if (includeUnknownRequirements && !entryLevel && maxExperience === null) {
    throw new SearchUsageError(
      '--include-unknown-requirements requires --entry-level or --max-experience',
    );
  }

  const explicit = [
    ['auto', parsed.values.location],
    ['municipality', parsed.values.municipality],
    ['region', parsed.values.region],
  ].filter(([, value]) => value !== undefined);
  if (explicit.length > 1) {
    throw new SearchUsageError('use only one of --location, --municipality, --region');
  }

  let location: SearchOptions['location'] = null;
  if (explicit.length === 1) {
    const [kind, name] = explicit[0];
    location = {
      kind: kind as 'auto' | LocationKind,
      name: String(name),
    };
  }

  return {
    help: false,
    options: {
      query,
      limit:
        parsed.values.limit === undefined
          ? 10
          : parsePositiveInteger(parsed.values.limit, '--limit'),
      offset:
        parsed.values.offset === undefined
          ? 0
          : parseNonNegativeInteger(parsed.values.offset, '--offset'),
      json: parsed.values.json === true,
      urls: parsed.values.urls === true,
      explain: parsed.values.explain === true,
      location,
      includeExpired: parsed.values['include-expired'] === true,
      includeUnknownLocation: parsed.values['include-unknown-location'] === true,
      dedupe: parsed.values['no-dedupe'] !== true,
      minScore:
        parsed.values['min-score'] === undefined ? null : parseScore(parsed.values['min-score']),
      skills,
      entryLevel,
      maxExperience,
      includeUnknownRequirements,
    },
  };
}

export function searchUsage(): string {
  return `Usage: node src/cli.ts search <query> [options]

Semantic search over live job ads. Location is parsed from the query and
filtered on workplace addresses; remaining words are embedded and ranked.

Options:
  --limit N                    maximum results (default: 10)
  --offset N                   skip the first N results (default: 0)
  --json                       machine-readable output
  --urls                       print one url per result, no headers
  --explain                    scores, occupation hint, model and timings
  --location <name>            municipality or region (overrides parsing)
  --municipality <name>        explicit municipality
  --region <name>              explicit region
  --include-expired            keep ads past deadline or validity
  --include-unknown-location   keep ads with no workplace address
  --no-dedupe                  do not collapse identical ads
  --min-score X                cosine cutoff from 0 to 1
  --skill NAME                 require a skill; repeat for OR
  --entry-level                explicit entry-level ads only
  --max-experience N           maximum required years of experience
  --include-unknown-requirements
                               include ads with unknown requirements
  -h, --help                   show this help

Examples:
  node src/cli.ts search "utvecklare i Stockholm"
  node src/cli.ts search "developer jobs in Stockholm" --limit 20
  node src/cli.ts search "utvecklare i Stockholm" --limit 10 --offset 10
  node src/cli.ts search "utvecklare i Stockholm" --limit 10 --urls
  node src/cli.ts search "sjuksköterska natt" --location Göteborg
  node src/cli.ts search "utvecklare" --skill Java --skill Python
  node src/cli.ts search "lager" --entry-level --max-experience 0`;
}
