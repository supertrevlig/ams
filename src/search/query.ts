import { listValue, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';
import { EMBEDDING_MODEL } from '../embedding.ts';
import { normalizeHttpUrl } from '../url.ts';
import type { LocationEntry } from './parse.ts';

export interface OccupationInfo {
  concept_id: string;
  name: string;
  ssyk_lvl4: string | null;
}

export interface AdRequirements {
  required: string[] | null;
  preferred: string[] | null;
  optional: string[] | null;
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
  fulltext: string | null;
  requirements: AdRequirements;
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
  skillIds: string[];
  entryLevel: boolean;
  maxExperience: number | null;
  includeUnknownRequirements: boolean;
  limit: number;
  offset: number;
  dateOrder?: 'newest' | 'oldest';
}

export interface ResolvedSkill {
  input: string;
  concept_id: string;
  label: string;
}

export class SkillResolutionError extends Error {}

const SKILL_ALIASES: Record<string, string> = {
  go: 'go programmeringssprak',
  golang: 'go programmeringssprak',
  js: 'javascript',
  ts: 'typescript',
  csharp: 'c#',
  'c sharp': 'c#',
};

function normalizeSkillName(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9#+./-]+/g, ' ')
    .replace(/\s+([#+])/g, '$1')
    .trim()
    .replace(/\s+/g, ' ');
}

export async function resolveSkills(
  connection: DuckDBConnection,
  names: readonly string[],
): Promise<ResolvedSkill[]> {
  const resolved = new Map<string, ResolvedSkill>();
  for (const input of names) {
    const normalized = normalizeSkillName(input);
    if (normalized === '') {
      throw new SkillResolutionError('--skill name is empty');
    }
    const lookup = SKILL_ALIASES[normalized] ?? normalized;
    const reader = await connection.runAndReadAll(
      `
        SELECT t.concept_id, c.preferred_label, c.deprecated, t.kind
        FROM skill_terms t
        JOIN skill_concepts c ON c.concept_id = t.concept_id
        WHERE t.normalized = $normalized
      `,
      { normalized: lookup },
    );
    const rows = reader.getRows().map((row) => ({
      conceptId: String(row[0]),
      label: String(row[1]),
      deprecated: row[2] === true,
      kind: String(row[3]),
    }));
    const active = rows.filter((row) => !row.deprecated);
    if (active.length === 0) {
      throw new SkillResolutionError(`unknown skill: "${input}"`);
    }
    const concepts = new Map<string, string>();
    for (const row of active) {
      concepts.set(row.conceptId, row.label);
    }
    let conceptId: string;
    if (concepts.size === 1) {
      conceptId = [...concepts.keys()][0];
    } else {
      const preferred = new Map<string, string>();
      for (const row of active) {
        if (row.kind === 'preferred') {
          preferred.set(row.conceptId, row.label);
        }
      }
      if (preferred.size !== 1) {
        const candidates = [...concepts.entries()]
          .sort((a, b) => a[1].localeCompare(b[1]))
          .map(([id, label]) => `${label} (${id})`)
          .join(', ');
        throw new SkillResolutionError(
          `ambiguous skill "${input}": ${candidates}`,
        );
      }
      conceptId = [...preferred.keys()][0];
    }
    if (!resolved.has(conceptId)) {
      resolved.set(conceptId, {
        input,
        concept_id: conceptId,
        label: concepts.get(conceptId) ?? input,
      });
    }
  }
  return [...resolved.values()];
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
  if (params.skillIds.length > 0) {
    where.push(`EXISTS (
      SELECT 1 FROM ad_skills s
      WHERE s.ad_id = a.id AND list_contains($skillIds, s.skill_id)
    )`);
  }
  if (params.entryLevel) {
    const entry = `(r.requirements_stated = true AND r.entry_level = true AND r.entry_level_confidence >= 0.7)`;
    where.push(
      params.includeUnknownRequirements
        ? `(${entry} OR coalesce(r.requirements_stated, false) = false)`
        : entry,
    );
  }
  if (params.maxExperience !== null) {
    const experience = `(r.experience_required = false OR (
      r.experience_required = true
      AND r.experience_min_years IS NOT NULL
      AND r.experience_min_years <= $maxExperience
    ))`;
    where.push(
      params.includeUnknownRequirements
        ? `(${experience} OR r.experience_required IS NULL)`
        : experience,
    );
  }

  const requirementsJoin =
    params.entryLevel || params.maxExperience !== null
      ? 'LEFT JOIN ad_requirements r ON r.ad_id = a.id'
      : '';

  const scored = params.vector !== null;
  const embeddingJoin = scored ? 'JOIN ad_embeddings e ON e.ad_id = a.id' : '';
  const scoreSelect = scored
    ? 'list_cosine_similarity(e.vector, $vector) AS score'
    : `${NULL_TEXT} AS score`;
  const order = scored
    ? 'score DESC, date_posted DESC NULLS LAST, ad_id'
    : `date_posted ${params.dateOrder === 'oldest' ? 'ASC' : 'DESC'} NULLS LAST, ad_id`;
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
      ${requirementsJoin}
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
  if (params.skillIds.length > 0) {
    values.skillIds = listValue(params.skillIds);
  }
  if (params.maxExperience !== null) {
    values.maxExperience = params.maxExperience;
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
      fulltext: null,
      requirements: { required: null, preferred: null, optional: null },
    };
  });

  const resultIds = results.map((result) => result.ad_id);
  const documents = await loadDocuments(connection, resultIds);
  for (const result of results) {
    const document = documents.get(result.ad_id);
    result.application_url = document?.application_url ?? null;
    result.fulltext = document?.fulltext ?? null;
  }

  const requirements = await loadRequirements(connection, resultIds);
  for (const result of results) {
    result.requirements = requirements.get(result.ad_id) ?? {
      required: null,
      preferred: null,
      optional: null,
    };
  }

  return { candidates, results };
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value ?? null;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function arrayItems(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    Array.isArray((value as { items?: unknown }).items)
  ) {
    return (value as { items: unknown[] }).items;
  }
  return [];
}

function requirementValues(value: unknown): string[] {
  const values: string[] = [];
  for (const item of arrayItems(parseJson(value))) {
    if (item === null || typeof item !== 'object') {
      continue;
    }
    const text = (item as Record<string, unknown>).value;
    if (typeof text === 'string' && text !== '') {
      values.push(text);
    }
  }
  return values;
}

function mergeValues(...lists: readonly (readonly string[])[]): string[] {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const list of lists) {
    for (const value of list) {
      if (!seen.has(value)) {
        seen.add(value);
        values.push(value);
      }
    }
  }
  return values;
}

interface RequirementRow {
  stated: boolean;
  required: string[];
  preferred: string[];
}

interface SkillBuckets {
  required: string[];
  preferred: string[];
  optional: string[];
}

async function loadRequirements(
  connection: DuckDBConnection,
  ids: readonly string[],
): Promise<Map<string, AdRequirements>> {
  const summaries = new Map<string, AdRequirements>();
  if (ids.length === 0) {
    return summaries;
  }
  const idList = listValue(ids);
  const requirementReader = await connection.runAndReadAll(
    `SELECT ad_id, requirements_stated, required_items, preferred_items
     FROM ad_requirements
     WHERE ad_id IN (SELECT unnest($ids))`,
    { ids: idList },
  );
  const requirements = new Map<string, RequirementRow>();
  for (const [adId, stated, requiredItems, preferredItems] of requirementReader.getRows()) {
    requirements.set(String(adId), {
      stated: stated === true,
      required: requirementValues(requiredItems),
      preferred: requirementValues(preferredItems),
    });
  }

  const skillReader = await connection.runAndReadAll(
    `SELECT ad_id, skill_label, status
     FROM ad_skills
     WHERE ad_id IN (SELECT unnest($ids))
     ORDER BY ad_id, skill_label`,
    { ids: idList },
  );
  const skills = new Map<string, SkillBuckets>();
  for (const [adId, label, status] of skillReader.getRows()) {
    if (label === null || label === undefined) {
      continue;
    }
    const id = String(adId);
    let buckets = skills.get(id);
    if (buckets === undefined) {
      buckets = { required: [], preferred: [], optional: [] };
      skills.set(id, buckets);
    }
    const text = String(label);
    if (status === 'required') {
      buckets.required.push(text);
    } else if (status === 'preferred') {
      buckets.preferred.push(text);
    } else if (status === 'mentioned') {
      buckets.optional.push(text);
    }
  }

  for (const id of ids) {
    const row = requirements.get(id);
    const buckets = skills.get(id);
    const required = mergeValues(row?.required ?? [], buckets?.required ?? []);
    const preferred = mergeValues(row?.preferred ?? [], buckets?.preferred ?? []);
    const optional = mergeValues(buckets?.optional ?? []);
    const known = row !== undefined && row.stated;
    summaries.set(id, {
      required: required.length > 0 ? required : known ? [] : null,
      preferred: preferred.length > 0 ? preferred : known ? [] : null,
      optional: optional.length > 0 ? optional : known ? [] : null,
    });
  }

  return summaries;
}

interface DocumentFields {
  application_url: string | null;
  fulltext: string | null;
}

async function loadDocuments(
  connection: DuckDBConnection,
  ids: readonly string[],
): Promise<Map<string, DocumentFields>> {
  const documents = new Map<string, DocumentFields>();
  if (ids.length === 0) {
    return documents;
  }
  const reader = await connection.runAndReadAll(
    `SELECT ad_id, application_url, text
     FROM ad_documents
     WHERE ad_id IN (SELECT unnest($ids))`,
    { ids: listValue(ids) },
  );
  for (const [adId, applicationUrl, text] of reader.getRows()) {
    documents.set(String(adId), {
      application_url: normalizeHttpUrl(nullableText(applicationUrl)),
      fulltext: nullableText(text),
    });
  }
  return documents;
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
      'missing view occupation_concept_embeddings; run `ams occupations --dry-run` once to apply migration 006',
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
        `no ${label} embeddings; run \`ams occupations\` to build them`,
      );
    }
    if (models.length !== 1 || models[0] !== EMBEDDING_MODEL) {
      throw new Error(
        `${label} embeddings use ${models.join(', ')}; expected ${EMBEDDING_MODEL}. Run \`ams occupations --refresh-embeddings\``,
      );
    }
  }
}
