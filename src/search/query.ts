import { listValue, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import { EMBEDDING_MODEL } from '../embedding.ts';
import { normalizeHttpUrl } from '../url.ts';
import type { LocationEntry } from './parse.ts';

export interface OccupationInfo {
  concept_id: string;
  name: string;
  ssyk_lvl4: string | null;
}

export interface AdResult {
  rank: number;
  score: number | null;
  ad_id: string;
  headline: string | null;
  employer_name: string | null;
  municipality: string | null;
  region: string | null;
  address_count: number;
  occupation: OccupationInfo | null;
  employment_type: string | null;
  date_posted: string | null;
  deadline: string | null;
  url: string | null;
  application_url: string | null;
  snippet: string | null;
}

export interface Hint extends OccupationInfo {
  score: number;
}

export interface SearchParams {
  vector: number[] | null;
  location: LocationEntry | null;
  includeExpired: boolean;
  includeUnknownLocation: boolean;
  dedupe: boolean;
  minScore: number | null;
  limit: number;
  offset: number;
}

export interface SearchRows {
  candidates: number;
  results: AdResult[];
}

const LIVE_PREDICATE = `a.is_valid
  AND (a.application_deadline IS NULL OR a.application_deadline >= current_timestamp)
  AND (a.application_deadline IS NOT NULL
       OR a.valid_through IS NULL
       OR a.valid_through >= current_date)`;

const NULL_TEXT = `NULL::VARCHAR`;

function nullableText(value: DuckDBValue | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return String(value);
}

function locationPredicate(location: LocationEntry, includeUnknown: boolean): string {
  const column = location.kind === 'municipality' ? 'municipality' : 'region';
  const match = `EXISTS (
    SELECT 1 FROM unnest(a.workplace_addresses) x
    WHERE x.${column} = $location
  )`;
  if (!includeUnknown) {
    return match;
  }
  return `(${match} OR coalesce(array_length(a.workplace_addresses), 0) = 0)`;
}

export async function searchAds(
  connection: DuckDBConnection,
  params: SearchParams,
): Promise<SearchRows> {
  const source = params.dedupe ? 'jobs_deduped' : 'ads';
  const where: string[] = [];
  if (!params.includeExpired) {
    where.push(LIVE_PREDICATE);
  }
  if (params.location !== null) {
    where.push(locationPredicate(params.location, params.includeUnknownLocation));
  }

  const scored = params.vector !== null;
  const embeddingJoin = scored ? 'JOIN ad_embeddings e ON e.ad_id = a.id' : '';
  const scoreSelect = scored
    ? 'list_cosine_similarity(e.vector, $vector) AS score'
    : `${NULL_TEXT} AS score`;
  const order = scored
    ? 'score DESC, date_posted DESC NULLS LAST, ad_id'
    : 'date_posted DESC NULLS LAST, ad_id';
  const minScore = scored && params.minScore !== null
    ? 'WHERE score >= $minScore'
    : '';

  const sql = `
    WITH candidates AS (
      SELECT
        a.id AS ad_id,
        a.headline,
        a.employer_name,
        a.employment_type,
        strftime(a.date_posted, '%Y-%m-%d') AS date_posted,
        strftime(a.application_deadline, '%Y-%m-%d') AS deadline,
        a.workplace_addresses[1].municipality AS municipality,
        a.workplace_addresses[1].region AS region,
        coalesce(array_length(a.workplace_addresses), 0) AS address_count,
        a.url,
        a.brief_description AS snippet,
        o.concept_id,
        o.occupation_name,
        o.ssyk_lvl4,
        ${scoreSelect}
      FROM ${source} a
      ${embeddingJoin}
      LEFT JOIN ad_occupations o ON o.ad_id = a.id
      WHERE ${where.length === 0 ? 'TRUE' : where.join('\n        AND ')}
    )
    SELECT *, count(*) OVER () AS candidates
    FROM candidates
    ${minScore}
    ORDER BY ${order}
    LIMIT $limit OFFSET $offset
  `;

  const values: Record<string, DuckDBValue> = {
    limit: params.limit,
    offset: params.offset,
  };
  if (params.vector !== null) {
    values.vector = listValue(params.vector);
  }
  if (params.location !== null) {
    values.location = params.location.name;
  }
  if (minScore !== '') {
    values.minScore = params.minScore;
  }

  const reader = await connection.runAndReadAll(sql, values);
  const rows = reader.getRowObjects();
  if (rows.length === 0) {
    if (params.offset === 0) {
      return { candidates: 0, results: [] };
    }
    const fallback = await connection.runAndReadAll(sql, {
      ...values,
      limit: 1,
      offset: 0,
    });
    const first = fallback.getRowObjects()[0];
    return {
      candidates: first === undefined ? 0 : Number(first.candidates),
      results: [],
    };
  }

  const candidates = Number(rows[0].candidates);
  const results = rows.map((row, index): AdResult => {
    const conceptId = nullableText(row.concept_id);
    const occupationName = nullableText(row.occupation_name);
    return {
      rank: params.offset + index + 1,
      score: row.score === null || row.score === undefined ? null : Number(row.score),
      ad_id: String(row.ad_id),
      headline: nullableText(row.headline),
      employer_name: nullableText(row.employer_name),
      municipality: nullableText(row.municipality),
      region: nullableText(row.region),
      address_count: Number(row.address_count),
      occupation:
        conceptId === null || occupationName === null
          ? null
          : {
              concept_id: conceptId,
              name: occupationName,
              ssyk_lvl4: nullableText(row.ssyk_lvl4),
            },
      employment_type: nullableText(row.employment_type),
      date_posted: nullableText(row.date_posted),
      deadline: nullableText(row.deadline),
      url: nullableText(row.url),
      application_url: null,
      snippet: nullableText(row.snippet),
    };
  });

  const applicationUrls = await loadApplicationUrls(
    connection,
    results.map((result) => result.ad_id),
  );
  for (const result of results) {
    result.application_url = applicationUrls.get(result.ad_id) ?? null;
  }

  return { candidates, results };
}

async function loadApplicationUrls(
  connection: DuckDBConnection,
  ids: readonly string[],
): Promise<Map<string, string>> {
  const urls = new Map<string, string>();
  if (ids.length === 0) {
    return urls;
  }
  const reader = await connection.runAndReadAll(
    `SELECT ad_id, application_url
     FROM ad_documents
     WHERE ad_id IN (SELECT unnest($ids))`,
    { ids: listValue(ids) },
  );
  for (const [adId, applicationUrl] of reader.getRows()) {
    const normalized = normalizeHttpUrl(nullableText(applicationUrl));
    if (normalized !== null) {
      urls.set(String(adId), normalized);
    }
  }
  return urls;
}

export async function searchHint(
  connection: DuckDBConnection,
  vector: number[],
): Promise<Hint | null> {
  const reader = await connection.runAndReadAll(
    `
      SELECT
        c.concept_id,
        c.preferred_label AS name,
        c.ssyk_lvl4,
        list_cosine_similarity(e.vector, $vector) AS score
      FROM occupation_concept_embeddings e
      JOIN occupation_concepts c ON c.concept_id = e.concept_id
      WHERE c.deprecated = false
      ORDER BY score DESC, c.concept_id
      LIMIT 1
    `,
    { vector: listValue(vector) },
  );
  const row = reader.getRowObjects()[0];
  if (row === undefined) {
    return null;
  }
  return {
    concept_id: String(row.concept_id),
    name: String(row.name),
    ssyk_lvl4: nullableText(row.ssyk_lvl4),
    score: Number(row.score),
  };
}

async function embeddingModels(
  connection: DuckDBConnection,
  view: string,
): Promise<string[]> {
  const reader = await connection.runAndReadAll(`SELECT DISTINCT model FROM ${view}`);
  return reader.getRows().map(([model]) => String(model));
}

export async function assertSearchSchema(connection: DuckDBConnection): Promise<void> {
  const view = await connection.runAndReadAll(`
    SELECT 1 FROM duckdb_views() WHERE view_name = 'occupation_concept_embeddings'
  `);
  if (view.getRows().length === 0) {
    throw new Error(
      'missing view occupation_concept_embeddings; run `node src/cli.ts occupations --dry-run` once to apply migration 006',
    );
  }

  const adModels = await embeddingModels(connection, 'ad_embeddings');
  const conceptModels = await embeddingModels(connection, 'occupation_concept_embeddings');
  for (const [label, models] of [
    ['ad', adModels],
    ['concept', conceptModels],
  ] as const) {
    if (models.length === 0) {
      throw new Error(
        `no ${label} embeddings; run \`node src/cli.ts occupations\` to build them`,
      );
    }
    if (models.length !== 1 || models[0] !== EMBEDDING_MODEL) {
      throw new Error(
        `${label} embeddings use ${models.join(', ')}; expected ${EMBEDDING_MODEL}. Run \`node src/cli.ts occupations --refresh-embeddings\``,
      );
    }
  }
}
