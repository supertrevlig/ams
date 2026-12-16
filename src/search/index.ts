import { existsSync } from 'node:fs';
import path from 'node:path';
import { openDb, type Db } from '../db.ts';
import { createEmbedder } from '../embedding.ts';
import { log } from '../log.ts';
import {
  loadGazetteer,
  parseQuery,
  parseSearchArgs,
  searchUsage,
  SearchUsageError,
  type SearchArgs,
} from './parse.ts';
import {
  assertSearchSchema,
  resolveSkills,
  searchAds,
  searchHint,
  SkillResolutionError,
  type Hint,
  type ResolvedSkill,
} from './query.ts';
import {
  renderJson,
  renderText,
  renderUrls,
  type SearchResult,
} from './render.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const MODEL_DIR = path.join(DATA_DIR, 'models');

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usageFailure(error: SearchUsageError): number {
  log.error(error.message);
  console.error(searchUsage());
  return 2;
}

export async function runSearch(argv: string[]): Promise<number> {
  let args: SearchArgs;
  try {
    args = parseSearchArgs(argv);
  } catch (error) {
    if (error instanceof SearchUsageError) {
      return usageFailure(error);
    }
    log.error(message(error));
    return 1;
  }

  if (args.help) {
    console.log(searchUsage());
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
    await assertSearchSchema(db.connection);
    const gazetteer = await loadGazetteer(db.connection);

    let parsed;
    try {
      parsed = parseQuery(options.query, gazetteer, options.location);
    } catch (error) {
      if (error instanceof SearchUsageError) {
        return usageFailure(error);
      }
      throw error;
    }

    if (parsed.textLocations.length > 1) {
      const names = parsed.textLocations.map((entry) => entry.name).join(', ');
      log.warn(
        `multiple locations in query (${names}); using ${parsed.location?.name ?? 'none'}`,
      );
    }

    if (options.minScore !== null && parsed.semantic === '') {
      return usageFailure(new SearchUsageError('--min-score requires search terms'));
    }

    let skills: ResolvedSkill[] = [];
    try {
      skills = await resolveSkills(db.connection, options.skills);
    } catch (error) {
      if (error instanceof SkillResolutionError) {
        return usageFailure(new SearchUsageError(error.message));
      }
      throw error;
    }

    let vector: number[] | null = null;
    let hint: Hint | null = null;
    let modelMs = 0;
    let embedMs = 0;
    let hintMs = 0;

    if (parsed.semantic !== '') {
      const embedder = createEmbedder({ cacheDir: MODEL_DIR });
      const modelStarted = Date.now();
      await embedder.load();
      modelMs = Date.now() - modelStarted;

      const embedStarted = Date.now();
      const embeddings = await embedder.embed([parsed.semantic]);
      const embedding = embeddings[0];
      if (embedding === undefined) {
        throw new Error('embedder returned no vector');
      }
      vector = embedding;
      embedMs = Date.now() - embedStarted;

      if (!options.urls) {
        const hintStarted = Date.now();
        hint = await searchHint(db.connection, vector);
        hintMs = Date.now() - hintStarted;
      }
    }

    const queryStarted = Date.now();
    const { candidates, results } = await searchAds(db.connection, {
      vector,
      location: parsed.location,
      includeExpired: options.includeExpired,
      includeUnknownLocation: options.includeUnknownLocation,
      dedupe: options.dedupe,
      minScore: options.minScore,
      skillIds: skills.map((skill) => skill.concept_id),
      entryLevel: options.entryLevel,
      maxExperience: options.maxExperience,
      includeUnknownRequirements: options.includeUnknownRequirements,
      limit: options.limit,
      offset: options.offset,
    });
    const queryMs = Date.now() - queryStarted + hintMs;

    if (options.urls) {
      const urls = renderUrls(results);
      if (urls !== '') {
        console.log(urls);
      }
      return 0;
    }

    const result: SearchResult = {
      raw: options.query,
      parsed,
      candidates,
      limit: options.limit,
      offset: options.offset,
      results,
      hint,
      timings: { model_ms: modelMs, embed_ms: embedMs, query_ms: queryMs },
      device: process.env.AMS_EMBED_DEVICE === 'cpu' ? 'cpu' : 'cuda',
      includeExpired: options.includeExpired,
      dedupe: options.dedupe,
      includeUnknownLocation: options.includeUnknownLocation,
      minScore: options.minScore,
      skills,
      entryLevel: options.entryLevel,
      maxExperience: options.maxExperience,
      includeUnknownRequirements: options.includeUnknownRequirements,
    };

    const output = options.json
      ? renderJson(result)
      : renderText(result, { explain: options.explain });
    console.log(output);
    return 0;
  } catch (error) {
    log.error(message(error));
    return 1;
  } finally {
    db.close();
  }
}
