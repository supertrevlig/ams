import type { DuckDBConnection } from '@duckdb/node-api';
import { AD_TEXT_CHARS } from './embed.ts';

interface EmbeddingCandidateRow {
  id: string;
  cursorKey: string;
  headline: string | null;
  briefDescription: string | null;
  documentText: string | null;
  revision: string;
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

// The assignment revision also follows the source concept, while the vector
// revision follows exactly the headline and document/brief fed to the model.
const ASSIGNMENT_REVISION = `md5(
  coalesce(a.text_hash, '') || chr(31) ||
  coalesce(d.content_hash, '') || chr(31) ||
  coalesce(json_extract_string(a.occupation, '$.occupationalCategory.codeValue'), '') || chr(31) ||
  coalesce(json_extract_string(a.occupation, '$.name'), '')
)`;

const EMBEDDING_REVISION = `md5(
  coalesce(a.headline, '') || chr(31) ||
  CASE
    WHEN d.text IS NOT NULL THEN coalesce(d.content_hash, '')
    ELSE md5(coalesce(a.brief_description, ''))
  END
)`;

export function candidateSql(limit: number | undefined): string {
  const limitClause = limit === undefined ? '' : `LIMIT ${Math.max(1, Math.floor(limit))}`;
  return `
    SELECT
      a.id,
      ${ASSIGNMENT_REVISION} AS revision,
      a.headline,
      a.brief_description,
      json_extract_string(a.occupation, '$.occupationalCategory.codeValue') AS source_id,
      json_extract_string(a.occupation, '$.name') AS source_name,
      (g.ad_id IS NOT NULL) AS has_assignment
    FROM ads a
    LEFT JOIN ad_documents d ON d.ad_id = a.id
    LEFT JOIN occupations_assignments g ON g.ad_id = a.id
    WHERE $refresh_all::BOOLEAN
       OR g.ad_id IS NULL
       OR g.source_hash IS DISTINCT FROM ${ASSIGNMENT_REVISION}
    ORDER BY a.valid_through ASC NULLS LAST, md5(a.id)
    ${limitClause}
  `;
}

const EMBEDDING_WHERE = `($refresh_embeddings::BOOLEAN
  OR e.ad_id IS NULL
  OR e.model <> $model
  OR e.source_hash IS DISTINCT FROM ${EMBEDDING_REVISION})`;

function embeddingCandidateSql(batch: number): string {
  return `
    SELECT a.id, md5(a.id) AS cursor_key, a.headline, a.brief_description,
           left(d.text, ${AD_TEXT_CHARS}) AS document_text,
           ${EMBEDDING_REVISION} AS revision
    FROM ads a
    LEFT JOIN ad_documents d ON d.ad_id = a.id
    LEFT JOIN occupations_embeddings e ON e.ad_id = a.id
    WHERE ${EMBEDDING_WHERE}
      AND md5(a.id) > $cursor
    ORDER BY md5(a.id)
    LIMIT ${Math.max(1, Math.floor(batch))}
  `;
}

export async function readEmbeddingCandidates(
  connection: DuckDBConnection,
  batch: number,
  cursor: string,
  refresh: boolean,
  model: string,
): Promise<EmbeddingCandidateRow[]> {
  const reader = await connection.runAndReadAll(embeddingCandidateSql(batch), {
    refresh_embeddings: refresh,
    model,
    cursor,
  });
  return reader.getRows().map((row) => ({
    id: String(row[0]),
    cursorKey: String(row[1]),
    headline: nullable(row[2]),
    briefDescription: nullable(row[3]),
    documentText: nullable(row[4]),
    revision: String(row[5] ?? ''),
  }));
}

export async function countPendingAdEmbeddings(
  connection: DuckDBConnection,
  refresh: boolean,
  model: string,
): Promise<number> {
  const reader = await connection.runAndReadAll(
    `SELECT count(*)
     FROM ads a
     LEFT JOIN ad_documents d ON d.ad_id = a.id
     LEFT JOIN occupations_embeddings e ON e.ad_id = a.id
     WHERE ${EMBEDDING_WHERE}`,
    { refresh_embeddings: refresh, model },
  );
  return Number(reader.getRows()[0][0]);
}
