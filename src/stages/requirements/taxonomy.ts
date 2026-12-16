import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DuckDBConnection } from '@duckdb/node-api';

export const SKILL_TAXONOMY_ENDPOINT =
  'https://taxonomy.api.jobtechdev.se/v1/taxonomy/graphql';
export const SKILL_PAGE_SIZE = 500;
export const SKILL_CATALOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 1_000;
const DEFAULT_TIMEOUT_MS = 60_000;
const USER_AGENT = 'ams-pipeline/0.1';
const MAX_PAGES = 100;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export type SkillTermKind = 'preferred' | 'alternative';

export interface SkillConceptRow {
  concept_id: string;
  preferred_label: string;
  definition: string | null;
  deprecated: boolean;
  replaced_by: string | null;
}

export interface SkillTermRow {
  concept_id: string;
  term: string;
  kind: SkillTermKind;
  normalized: string;
}

export interface SkillCatalog {
  concepts: SkillConceptRow[];
  terms: SkillTermRow[];
  pages: number;
  fetchedAt: string;
  source: string;
  hash: string;
}

export interface SkillCatalogMeta {
  fetchedAt: string | null;
  hash: string | null;
  concepts: number;
  terms: number;
  pages: number;
}

export interface SkillTaxonomyClientOptions {
  endpoint?: string;
  pageSize?: number;
  attempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface SkillTaxonomyClient {
  fetchAll(): Promise<SkillCatalog>;
}

export interface EnsureSkillCatalogOptions {
  refresh: boolean;
  dryRun: boolean;
}

export interface EnsureSkillCatalogDeps {
  fetchCatalog: () => Promise<SkillCatalog>;
  tmpDir: string;
  now?: Date;
}

export interface EnsureSkillCatalogResult {
  catalog: SkillCatalog | null;
  refreshed: boolean;
  stale: boolean;
}

/**
 * Skill terms keep the punctuation that distinguishes C#, C++, .NET and
 * Node.js. Ad text matching uses the same key.
 */
export function normalizeSkillTerm(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9#+./-]+/g, ' ')
    .replace(/\s+([#+])/g, '$1')
    .trim()
    .replace(/\s+/g, ' ');
}

export function skillCatalogHash(
  concepts: readonly SkillConceptRow[],
  terms: readonly SkillTermRow[],
): string {
  const lines: string[] = [];
  for (const concept of [...concepts].sort((a, b) =>
    a.concept_id.localeCompare(b.concept_id),
  )) {
    lines.push(
      `c|${concept.concept_id}|${concept.preferred_label}|${concept.deprecated ? 1 : 0}|${concept.replaced_by ?? ''}`,
    );
  }
  for (const term of [...terms].sort(
    (a, b) =>
      a.concept_id.localeCompare(b.concept_id) ||
      a.term.localeCompare(b.term) ||
      a.kind.localeCompare(b.kind),
  )) {
    lines.push(`t|${term.concept_id}|${term.term}|${term.kind}|${term.normalized}`);
  }
  return createHash('md5').update(lines.join('\n')).digest('hex');
}

export function skillCatalogNeeded(
  fetchedAt: string | null,
  refresh: boolean,
  now: Date = new Date(),
  maxAgeMs: number = SKILL_CATALOG_MAX_AGE_MS,
): boolean {
  if (refresh || fetchedAt === null) {
    return true;
  }
  const time = Date.parse(fetchedAt);
  if (!Number.isFinite(time)) {
    return true;
  }
  return now.getTime() - time > maxAgeMs;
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
    concepts(type: "skill", limit: ${limit}, offset: ${offset}, include_deprecated: true) {
      id
      preferred_label
      alternative_labels
      definition
      deprecated
      replaced_by { id }
    }
  }`;
}

interface ParsedPage {
  concepts: SkillConceptRow[];
  terms: SkillTermRow[];
}

function parsePage(payload: unknown): ParsedPage {
  const root = asRecord(payload);
  if (root === null) {
    throw new Error('skill taxonomy response is not an object');
  }
  const errors = asArray(root.errors);
  if (errors.length > 0) {
    const first = asRecord(errors[0]);
    throw new Error(
      `skill taxonomy query failed: ${asString(first?.message) ?? 'unknown error'}`,
    );
  }
  const data = asRecord(root.data);
  const rawConcepts = asArray(data?.concepts);

  const concepts: SkillConceptRow[] = [];
  const terms: SkillTermRow[] = [];
  const seenConcepts = new Set<string>();
  const seenTerms = new Set<string>();

  const addTerm = (conceptId: string, raw: unknown, kind: SkillTermKind): void => {
    const term = asString(raw);
    if (term === null) {
      return;
    }
    const normalized = normalizeSkillTerm(term);
    if (normalized === '') {
      return;
    }
    const key = `${conceptId}\u0000${term}\u0000${kind}`;
    if (seenTerms.has(key)) {
      return;
    }
    seenTerms.add(key);
    terms.push({ concept_id: conceptId, term, kind, normalized });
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
    const replacedBy = asArray(record.replaced_by)[0];
    concepts.push({
      concept_id: id,
      preferred_label: label,
      definition: asString(record.definition),
      deprecated: record.deprecated === true,
      replaced_by: asString(asRecord(replacedBy)?.id),
    });
    addTerm(id, label, 'preferred');
    for (const alternative of asArray(record.alternative_labels)) {
      addTerm(id, alternative, 'alternative');
    }
  }

  return { concepts, terms };
}

export function createSkillTaxonomyClient(
  options: SkillTaxonomyClientOptions = {},
): SkillTaxonomyClient {
  const endpoint = options.endpoint ?? SKILL_TAXONOMY_ENDPOINT;
  const pageSize = options.pageSize ?? SKILL_PAGE_SIZE;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function fetchPage(offset: number): Promise<ParsedPage> {
    const url = `${endpoint}?query=${encodeURIComponent(buildQuery(offset, pageSize))}`;
    let lastError = 'request failed';

    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await fetchImpl(url, {
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) {
          return parsePage(await response.json());
        }
        lastError = `HTTP ${response.status}`;
        if (!RETRYABLE_STATUS.has(response.status)) {
          throw new Error(`skill taxonomy ${lastError}`);
        }
      } catch (error) {
        lastError = message(error);
      }
      if (attempt + 1 < attempts) {
        await sleep(backoffMs * (attempt + 1) * (attempt + 1));
      }
    }
    throw new Error(`skill taxonomy request failed: ${lastError}`);
  }

  async function fetchAll(): Promise<SkillCatalog> {
    const concepts: SkillConceptRow[] = [];
    const terms: SkillTermRow[] = [];
    const seenConcepts = new Set<string>();
    const seenTerms = new Set<string>();
    let offset = 0;
    let pages = 0;

    while (pages < MAX_PAGES) {
      const page = await fetchPage(offset);
      pages += 1;

      for (const concept of page.concepts) {
        if (seenConcepts.has(concept.concept_id)) {
          continue;
        }
        seenConcepts.add(concept.concept_id);
        concepts.push(concept);
      }
      for (const term of page.terms) {
        const key = `${term.concept_id}\u0000${term.term}\u0000${term.kind}`;
        if (seenTerms.has(key)) {
          continue;
        }
        seenTerms.add(key);
        terms.push(term);
      }

      if (page.concepts.length < pageSize) {
        break;
      }
      offset += pageSize;
    }

    if (pages >= MAX_PAGES) {
      throw new Error(`skill taxonomy exceeded ${MAX_PAGES} pages`);
    }

    return {
      concepts,
      terms,
      pages,
      fetchedAt: new Date().toISOString(),
      source: endpoint,
      hash: skillCatalogHash(concepts, terms),
    };
  }

  return { fetchAll };
}

const CONCEPT_COLUMNS = `{
  concept_id: 'VARCHAR',
  preferred_label: 'VARCHAR',
  definition: 'VARCHAR',
  deprecated: 'BOOLEAN',
  replaced_by: 'VARCHAR'
}`;

const TERM_COLUMNS = `{
  concept_id: 'VARCHAR',
  term: 'VARCHAR',
  kind: 'VARCHAR',
  normalized: 'VARCHAR'
}`;

export async function storeSkillCatalog(
  connection: DuckDBConnection,
  catalog: SkillCatalog,
  tmpDir: string,
): Promise<void> {
  await mkdir(tmpDir, { recursive: true });
  const conceptFile = path.join(tmpDir, `skills-concepts-${randomUUID()}.ndjson`);
  const termFile = path.join(tmpDir, `skills-terms-${randomUUID()}.ndjson`);

  await writeFile(
    conceptFile,
    catalog.concepts.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );
  await writeFile(
    termFile,
    catalog.terms.map((row) => JSON.stringify(row)).join('\n') + '\n',
  );

  try {
    await connection.run('BEGIN');
    try {
      await connection.run('DELETE FROM requirements_skill_terms');
      await connection.run('DELETE FROM requirements_skill_concepts');
      await connection.run(
        `CREATE OR REPLACE TEMP TABLE skills_concept_batch AS
         SELECT * FROM read_json($path, format = 'newline_delimited',
                                 columns = ${CONCEPT_COLUMNS})`,
        { path: conceptFile },
      );
      await connection.run(`
        INSERT INTO requirements_skill_concepts
          (concept_id, preferred_label, definition, deprecated, replaced_by)
        SELECT concept_id, preferred_label, definition, deprecated, replaced_by
        FROM skills_concept_batch
      `);
      await connection.run(
        `CREATE OR REPLACE TEMP TABLE skills_term_batch AS
         SELECT * FROM read_json($path, format = 'newline_delimited',
                                 columns = ${TERM_COLUMNS})`,
        { path: termFile },
      );
      await connection.run(`
        INSERT INTO requirements_skill_terms
          (concept_id, term, kind, normalized)
        SELECT concept_id, term, kind, normalized
        FROM skills_term_batch
      `);
      await connection.run(
        `INSERT OR REPLACE INTO requirements_meta (key, value) VALUES
           ('skills_fetched_at', $fetchedAt),
           ('skills_catalog_hash', $hash),
           ('skills_concepts', $concepts),
           ('skills_terms', $terms),
           ('skills_pages', $pages)`,
        {
          fetchedAt: catalog.fetchedAt,
          hash: catalog.hash,
          concepts: String(catalog.concepts.length),
          terms: String(catalog.terms.length),
          pages: String(catalog.pages),
        },
      );
      await connection.run('COMMIT');
    } catch (error) {
      try {
        await connection.run('ROLLBACK');
      } catch {
        // The original error matters more.
      }
      throw error;
    }
  } finally {
    await rm(conceptFile, { force: true });
    await rm(termFile, { force: true });
  }
}

export async function readSkillCatalogMeta(
  connection: DuckDBConnection,
): Promise<SkillCatalogMeta> {
  const reader = await connection.runAndReadAll(`
    SELECT key, value FROM requirements_meta
    WHERE key IN (
      'skills_fetched_at', 'skills_catalog_hash',
      'skills_concepts', 'skills_terms', 'skills_pages'
    )
  `);
  const values = new Map<string, string>();
  for (const [key, value] of reader.getRows()) {
    values.set(String(key), String(value));
  }
  return {
    fetchedAt: values.get('skills_fetched_at') ?? null,
    hash: values.get('skills_catalog_hash') ?? null,
    concepts: Number(values.get('skills_concepts') ?? 0),
    terms: Number(values.get('skills_terms') ?? 0),
    pages: Number(values.get('skills_pages') ?? 0),
  };
}

export async function readSkillCatalog(
  connection: DuckDBConnection,
): Promise<SkillCatalog | null> {
  const conceptReader = await connection.runAndReadAll(`
    SELECT concept_id, preferred_label, definition, deprecated, replaced_by
    FROM requirements_skill_concepts
    ORDER BY concept_id
  `);
  const concepts: SkillConceptRow[] = conceptReader.getRows().map((row) => ({
    concept_id: String(row[0]),
    preferred_label: String(row[1]),
    definition: row[2] === null ? null : String(row[2]),
    deprecated: row[3] === true,
    replaced_by: row[4] === null ? null : String(row[4]),
  }));
  if (concepts.length === 0) {
    return null;
  }

  const termReader = await connection.runAndReadAll(`
    SELECT concept_id, term, kind, normalized
    FROM requirements_skill_terms
    ORDER BY concept_id, term, kind
  `);
  const terms: SkillTermRow[] = termReader.getRows().map((row) => ({
    concept_id: String(row[0]),
    term: String(row[1]),
    kind: String(row[2]) as SkillTermKind,
    normalized: String(row[3]),
  }));

  const meta = await readSkillCatalogMeta(connection);
  return {
    concepts,
    terms,
    pages: meta.pages,
    fetchedAt: meta.fetchedAt ?? '',
    source: 'cache',
    hash: meta.hash ?? skillCatalogHash(concepts, terms),
  };
}

export async function ensureSkillCatalog(
  connection: DuckDBConnection,
  options: EnsureSkillCatalogOptions,
  deps: EnsureSkillCatalogDeps,
): Promise<EnsureSkillCatalogResult> {
  const meta = await readSkillCatalogMeta(connection);
  const stale = skillCatalogNeeded(meta.fetchedAt, options.refresh, deps.now);

  if (!stale) {
    const cached = await readSkillCatalog(connection);
    if (cached !== null) {
      return { catalog: cached, refreshed: false, stale: false };
    }
  }

  if (options.dryRun) {
    const cached = await readSkillCatalog(connection);
    if (cached === null) {
      throw new Error('skill catalog not loaded; run without --dry-run first');
    }
    return { catalog: cached, refreshed: false, stale: true };
  }

  const catalog = await deps.fetchCatalog();
  await storeSkillCatalog(connection, catalog, deps.tmpDir);
  return { catalog, refreshed: true, stale: false };
}
