import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { openDb, type Db } from '../db.ts';
import { log } from '../log.ts';
import { dbPath } from '../paths.ts';
import {
  loadGazetteer,
  resolveLocation,
  SearchUsageError,
  type LocationEntry,
} from './parse.ts';
import {
  resolveSkills,
  searchAds,
  SkillResolutionError,
  type ResolvedSkill,
} from './query.ts';
import {
  renderListJson,
  renderListText,
  renderUrls,
  type ListResult,
} from './render.ts';

const DB_PATH = dbPath();

export interface ListOptions {
  limit: number;
  offset: number;
  sort: 'newest' | 'oldest';
  location: string | null;
  skills: string[];
  includeExpired: boolean;
  dedupe: boolean;
  json: boolean;
  urls: boolean;
}

export type ListArgs = { help: true } | { help: false; options: ListOptions };

export class ListUsageError extends Error {}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parsePositiveInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new ListUsageError(`invalid ${flag}: ${value} (expected a positive integer)`);
  }
  return parsed;
}

function parseNonNegativeInteger(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ListUsageError(
      `invalid ${flag}: ${value} (expected a non-negative integer)`,
    );
  }
  return parsed;
}

export function parseListArgs(argv: string[]): ListArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        limit: { type: 'string' },
        offset: { type: 'string' },
        sort: { type: 'string' },
        location: { type: 'string' },
        skill: { type: 'string', multiple: true },
        'include-expired': { type: 'boolean', default: false },
        'no-dedupe': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        urls: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new ListUsageError(message(error));
  }

  if (parsed.values.help === true) {
    return { help: true };
  }
  if (parsed.positionals.length > 0) {
    throw new ListUsageError(`unexpected arguments: ${parsed.positionals.join(' ')}`);
  }
  if (parsed.values.urls === true && parsed.values.json === true) {
    throw new ListUsageError('--urls cannot be combined with --json');
  }

  const sort = parsed.values.sort ?? 'newest';
  if (sort !== 'newest' && sort !== 'oldest') {
    throw new ListUsageError(
      `invalid --sort: ${sort} (expected newest or oldest)`,
    );
  }

  const skills = (parsed.values.skill ?? []).map((skill) => skill.trim());
  if (skills.some((skill) => skill === '')) {
    throw new ListUsageError('--skill name is empty');
  }

  const location =
    parsed.values.location === undefined
      ? null
      : parsed.values.location.trim();
  if (location === '') {
    throw new ListUsageError('--location is empty');
  }

  return {
    help: false,
    options: {
      limit:
        parsed.values.limit === undefined
          ? 10
          : parsePositiveInteger(parsed.values.limit, '--limit'),
      offset:
        parsed.values.offset === undefined
          ? 0
          : parseNonNegativeInteger(parsed.values.offset, '--offset'),
      sort,
      location,
      skills,
      includeExpired: parsed.values['include-expired'] === true,
      dedupe: parsed.values['no-dedupe'] !== true,
      json: parsed.values.json === true,
      urls: parsed.values.urls === true,
    },
  };
}

export function listUsage(): string {
  return `Usage: ams list [options]

List live job ads by posted date. No query or embedding model is used.

Options:
  --limit N                    maximum results (default: 10)
  --offset N                   skip the first N results (default: 0)
  --sort newest|oldest         posted date order (default: newest)
  --location <name>            municipality or region
  --skill NAME                 require a skill; repeat for OR
  --include-expired            keep ads past deadline or validity
  --no-dedupe                  do not collapse identical ads
  --json                       machine-readable output
  --urls                       print one url per result, no headers
  -h, --help                   show this help

Examples:
  ams list
  ams list --limit 20 --offset 20
  ams list --sort oldest
  ams list --location Göteborg
  ams list --skill Java --skill Python
  ams list --include-expired --json
  ams list --urls`;
}

export async function runList(argv: string[]): Promise<number> {
  let args: ListArgs;
  try {
    args = parseListArgs(argv);
  } catch (error) {
    if (error instanceof ListUsageError) {
      log.error(error.message);
      console.error(listUsage());
      return 2;
    }
    log.error(message(error));
    return 1;
  }

  if (args.help) {
    console.log(listUsage());
    return 0;
  }

  const options = args.options;
  if (!existsSync(DB_PATH)) {
    log.error(`database not found: ${DB_PATH}`);
    return 1;
  }

  let db: Db;
  try {
    db = await openDb({ path: DB_PATH, readOnly: true });
  } catch (error) {
    log.error(`could not open ${DB_PATH}: ${message(error)}`);
    return 1;
  }

  try {
    let skills: ResolvedSkill[] = [];
    try {
      skills = await resolveSkills(db.connection, options.skills);
    } catch (error) {
      if (error instanceof SkillResolutionError) {
        log.error(error.message);
        console.error(listUsage());
        return 2;
      }
      throw error;
    }

    let location: LocationEntry | null = null;
    if (options.location !== null) {
      const gazetteer = await loadGazetteer(db.connection);
      try {
        location = resolveLocation(gazetteer, options.location, 'auto');
      } catch (error) {
        if (error instanceof SearchUsageError) {
          log.error(error.message);
          console.error(listUsage());
          return 2;
        }
        throw error;
      }
    }

    const { candidates, results } = await searchAds(db.connection, {
      vector: null,
      location,
      includeExpired: options.includeExpired,
      includeUnknownLocation: false,
      dedupe: options.dedupe,
      minScore: null,
      skillIds: skills.map((skill) => skill.concept_id),
      entryLevel: false,
      maxExperience: null,
      includeUnknownRequirements: false,
      limit: options.limit,
      offset: options.offset,
      dateOrder: options.sort,
    });

    if (options.urls) {
      const urls = renderUrls(results);
      if (urls !== '') {
        console.log(urls);
      }
      return 0;
    }

    const result: ListResult = {
      sort: options.sort,
      location,
      candidates,
      limit: options.limit,
      offset: options.offset,
      results,
      includeExpired: options.includeExpired,
      dedupe: options.dedupe,
      skills,
    };
    console.log(
      options.json ? renderListJson(result) : renderListText(result),
    );
    return 0;
  } catch (error) {
    log.error(message(error));
    return 1;
  } finally {
    db.close();
  }
}
