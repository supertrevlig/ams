import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';
import { normalizeLabel } from './normalize.ts';

export const TAXONOMY_ENDPOINT = 'https://taxonomy.api.jobtechdev.se/v1/taxonomy/graphql';
export const TAXONOMY_PAGE_SIZE = 500;

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const USER_AGENT = 'ams-pipeline/0.1';
const MAX_PAGES = 100;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export type TermKind = 'preferred' | 'alternative' | 'job_title' | 'keyword';
export type RelationKind = 'substituted_by' | 'related';

export interface TaxonomyConceptRow {
  concept_id: string;
  preferred_label: string;
  definition: string | null;
  deprecated: boolean;
  replaced_by: string | null;
  ssyk_lvl4: string | null;
  ssyk_label: string | null;
  isco_lvl4: string | null;
  isco_label: string | null;
  occupation_field: string | null;
  occupation_field_id: string | null;
}

export interface TaxonomyTermRow {
  concept_id: string;
  term: string;
  kind: TermKind;
  normalized: string;
}

export interface TaxonomyRelationRow {
  from_id: string;
  relation: RelationKind;
  to_id: string;
}

export interface TaxonomySnapshot {
  concepts: TaxonomyConceptRow[];
  terms: TaxonomyTermRow[];
  relations: TaxonomyRelationRow[];
  pages: number;
  fetchedAt: string;
  source: string;
}

export interface TaxonomyClientOptions {
  endpoint?: string;
  pageSize?: number;
  maxPages?: number;
  attempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface TaxonomyClient {
  fetchAll(): Promise<TaxonomySnapshot>;
}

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function buildQuery(offset: number, limit: number): string {
  return `query {
    concepts(type: "occupation-name", limit: ${limit}, offset: ${offset}, include_deprecated: true) {
      id
      preferred_label
      alternative_labels
      deprecated
      definition
      broader(type: ["ssyk-level-4", "isco-level-4"]) {
        id
        type
        preferred_label
        ssyk_code_2012
        isco_code_08
        broader { id type preferred_label }
      }
      related(type: ["job-title", "keyword", "occupation-field"]) {
        id
        type
        preferred_label
      }
      replaced_by { id }
      substituted_by { id }
    }
  }`;
}

interface ParsedPage {
  concepts: TaxonomyConceptRow[];
  terms: TaxonomyTermRow[];
  relations: TaxonomyRelationRow[];
}

function parsePage(payload: unknown): ParsedPage {
  const root = asRecord(payload);
  if (root === null) {
    throw new Error('taxonomy response is not an object');
  }
  const errors = asArray(root.errors);
  if (errors.length > 0) {
    const first = asRecord(errors[0]);
    throw new Error(`taxonomy query failed: ${asString(first?.message) ?? 'unknown error'}`);
  }
  const data = asRecord(root.data);
  const rawConcepts = asArray(data?.concepts);

  const concepts: TaxonomyConceptRow[] = [];
  const terms: TaxonomyTermRow[] = [];
  const relations: TaxonomyRelationRow[] = [];
  const seenConcepts = new Set<string>();
  const seenTerms = new Set<string>();
  const seenRelations = new Set<string>();

  const addTerm = (conceptId: string, term: string | null, kind: TermKind): void => {
    if (term === null) {
      return;
    }
    const normalized = normalizeLabel(term);
    if (normalized === '') {
      return;
    }
    const key = `${conceptId}\u0000${kind}\u0000${term}`;
    if (seenTerms.has(key)) {
      return;
    }
    seenTerms.add(key);
    terms.push({ concept_id: conceptId, term, kind, normalized });
  };

  const addRelation = (from: string, relation: RelationKind, to: string | null): void => {
    if (to === null || from === to) {
      return;
    }
    const key = `${from}\u0000${relation}\u0000${to}`;
    if (seenRelations.has(key)) {
      return;
    }
    seenRelations.add(key);
    relations.push({ from_id: from, relation, to_id: to });
  };

  for (const raw of rawConcepts) {
    const record = asRecord(raw);
    if (record === null) {
      continue;
    }
    const id = asString(record.id);
    const label = asString(record.preferred_label);
    if (id === null || label === null || seenConcepts.has(id)) {
      continue;
    }
    seenConcepts.add(id);

    const broader = asArray(record.broader).flatMap((item) => {
      const entry = asRecord(item);
      return entry === null ? [] : [entry];
    });
    const ssyk = broader.find((entry) => entry.type === 'ssyk-level-4');
    const isco = broader.find((entry) => entry.type === 'isco-level-4');

    const related = asArray(record.related).flatMap((item) => {
      const entry = asRecord(item);
      return entry === null ? [] : [entry];
    });
    const field = related.find((entry) => entry.type === 'occupation-field');
    const ssykBroader = asArray(ssyk?.broader).flatMap((item) => {
      const entry = asRecord(item);
      return entry === null ? [] : [entry];
    });
    const ssykField = ssykBroader.find((entry) => entry.type === 'occupation-field');

    const replacedBy = asArray(record.replaced_by)[0];
    const replacedById = asString(asRecord(replacedBy)?.id);

    concepts.push({
      concept_id: id,
      preferred_label: label,
      definition: asString(record.definition),
      deprecated: record.deprecated === true,
      replaced_by: replacedById,
      ssyk_lvl4: asString(ssyk?.ssyk_code_2012),
      ssyk_label: asString(ssyk?.preferred_label),
      isco_lvl4: asString(isco?.isco_code_08),
      isco_label: asString(isco?.preferred_label) ?? asString(ssyk?.preferred_label),
      occupation_field: asString(field?.preferred_label) ?? asString(ssykField?.preferred_label),
      occupation_field_id: asString(field?.id) ?? asString(ssykField?.id),
    });

    addTerm(id, label, 'preferred');
    for (const alternative of asArray(record.alternative_labels)) {
      addTerm(id, asString(alternative), 'alternative');
    }
    for (const entry of related) {
      const relatedLabel = asString(entry.preferred_label);
      if (entry.type === 'job-title') {
        addTerm(id, relatedLabel, 'job_title');
      } else if (entry.type === 'keyword') {
        addTerm(id, relatedLabel, 'keyword');
      }
      addRelation(id, 'related', asString(entry.id));
    }
    for (const substitute of asArray(record.substituted_by)) {
      addRelation(id, 'substituted_by', asString(asRecord(substitute)?.id));
    }
  }

  return { concepts, terms, relations };
}

export function createTaxonomyClient(options: TaxonomyClientOptions = {}): TaxonomyClient {
  const endpoint = options.endpoint ?? TAXONOMY_ENDPOINT;
  const pageSize = options.pageSize ?? TAXONOMY_PAGE_SIZE;
  const maxPages = options.maxPages ?? MAX_PAGES;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new Error('taxonomy maxPages must be a positive integer');
  }
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request(offset: number): Promise<ParsedPage> {
    const url = `${endpoint}?query=${encodeURIComponent(buildQuery(offset, pageSize))}`;
    let lastError = 'request failed';

    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await fetchImpl(url, {
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        const body = await response.text();
        if (response.status === 200) {
          return parsePage(JSON.parse(body));
        }
        if (!RETRYABLE_STATUS.has(response.status)) {
          throw new Error(`taxonomy HTTP ${response.status}`);
        }
        lastError = `taxonomy HTTP ${response.status}`;
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('taxonomy query failed')) {
          throw error;
        }
        lastError = message(error);
      }
      if (attempt + 1 < attempts) {
        const factor = (attempt + 1) * (attempt + 1);
        await sleep(backoffMs * factor);
      }
    }
    throw new Error(lastError);
  }

  async function fetchAll(): Promise<TaxonomySnapshot> {
    const concepts: TaxonomyConceptRow[] = [];
    const terms: TaxonomyTermRow[] = [];
    const relations: TaxonomyRelationRow[] = [];
    const seenConcepts = new Set<string>();
    let pages = 0;

    for (let offset = 0; pages < maxPages; offset += pageSize) {
      const page = await request(offset);
      pages += 1;
      for (const concept of page.concepts) {
        if (!seenConcepts.has(concept.concept_id)) {
          seenConcepts.add(concept.concept_id);
          concepts.push(concept);
        }
      }
      terms.push(...page.terms);
      relations.push(...page.relations);
      if (page.concepts.length < pageSize) {
        break;
      }
      if (pages === maxPages) {
        throw new Error(`taxonomy page limit reached (${maxPages}) without a short final page`);
      }
    }

    return {
      concepts,
      terms,
      relations,
      pages,
      fetchedAt: new Date().toISOString(),
      source: endpoint,
    };
  }

  return { fetchAll };
}

const CONCEPT_COLUMNS = `{
  concept_id: 'VARCHAR',
  preferred_label: 'VARCHAR',
  definition: 'VARCHAR',
  deprecated: 'BOOLEAN',
  replaced_by: 'VARCHAR',
  ssyk_lvl4: 'VARCHAR',
  ssyk_label: 'VARCHAR',
  isco_lvl4: 'VARCHAR',
  isco_label: 'VARCHAR',
  occupation_field: 'VARCHAR',
  occupation_field_id: 'VARCHAR'
}`;

const TERM_COLUMNS = `{
  concept_id: 'VARCHAR',
  term: 'VARCHAR',
  kind: 'VARCHAR',
  normalized: 'VARCHAR'
}`;

const RELATION_COLUMNS = `{
  from_id: 'VARCHAR',
  relation: 'VARCHAR',
  to_id: 'VARCHAR'
}`;

async function loadRows(
  connection: DuckDBConnection,
  tmpDir: string,
  table: string,
  columns: string,
  rows: readonly object[],
): Promise<void> {
  await connection.run(`DELETE FROM ${table}`);
  if (rows.length === 0) {
    return;
  }
  const file = path.join(tmpDir, `taxonomy-${randomUUID()}.ndjson`);
  await writeFile(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  try {
    await connection.run(
      `CREATE OR REPLACE TEMP TABLE taxonomy_batch AS
       SELECT * FROM read_json($path, format = 'newline_delimited', columns = ${columns})`,
      { path: file },
    );
    await connection.run(`INSERT INTO ${table} SELECT * FROM taxonomy_batch`);
  } finally {
    await rm(file, { force: true });
  }
}

export async function storeTaxonomy(
  connection: DuckDBConnection,
  snapshot: TaxonomySnapshot,
  tmpDir: string,
): Promise<void> {
  await mkdir(tmpDir, { recursive: true });
  await connection.run('BEGIN');
  try {
    await loadRows(connection, tmpDir, 'occupations_concepts', CONCEPT_COLUMNS, snapshot.concepts);
    await loadRows(connection, tmpDir, 'occupations_terms', TERM_COLUMNS, snapshot.terms);
    await loadRows(connection, tmpDir, 'occupations_relations', RELATION_COLUMNS, snapshot.relations);

    await connection.run('DELETE FROM occupations_meta');
    await connection.run(
      `INSERT INTO occupations_meta (key, value) VALUES
         ('taxonomy_fetched_at', $fetched),
         ('taxonomy_source', $source),
         ('taxonomy_pages', $pages),
         ('taxonomy_concepts', $concepts),
         ('taxonomy_active', $active),
         ('taxonomy_terms', $terms)`,
      {
        fetched: snapshot.fetchedAt,
        source: snapshot.source,
        pages: String(snapshot.pages),
        concepts: String(snapshot.concepts.length),
        active: String(snapshot.concepts.filter((concept) => !concept.deprecated).length),
        terms: String(snapshot.terms.length),
      },
    );
    await connection.run('COMMIT');
  } catch (error) {
    try {
      await connection.run('ROLLBACK');
    } catch {
      // The connection may already be unusable; the original error matters more.
    }
    throw error;
  }
}
