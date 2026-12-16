import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';
import {
  buildTaxonomyIndex,
  matchText,
  type ConceptInfo,
  type RelationRow,
  type TermRow,
} from '../src/stages/occupations/assign.ts';

const OUT_DIR = '/tmp/opencode/gold';
const SAMPLE_PATH = path.join(OUT_DIR, 'sample.json');
const BATCH_SIZE = 30;

interface SampleRow {
  ad_id: string;
  stratum: string;
  method: string;
  flags: string[];
  concept_id: string | null;
  source_concept_id: string | null;
  confidence: number | null;
  headline: string;
  text: string | null;
  enrichment_label: string | null;
  enrichment_concept_id: string | null;
  similarity: number | null;
  knn: Array<{ id: string; score: number }>;
}

interface Candidate {
  id: string;
  label: string;
  ssyk: string | null;
}

interface BatchAd {
  ad_id: string;
  headline: string;
  text: string;
  candidates: Candidate[];
}

function listItems(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map(String);
  }
  const items = (value as { items?: unknown }).items;
  return Array.isArray(items) ? items.map(String) : [];
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

const db = await openDb({ path: dbPath(), readOnly: true });
try {
  const sampleReader = await db.connection.runAndReadAll(`
    WITH base AS (
      SELECT o.ad_id, o.method, o.flags, o.concept_id, o.confidence,
             g.source_concept_id, a.headline, a.brief_description,
             left(d.text, 800) AS text,
             json_extract_string(a.text_enrichments_results,
               '$.enriched_result.enriched_candidates.occupations[0].concept_label') AS enrichment_label,
             CASE
               WHEN o.method IN ('source', 'source_remapped')
                    AND list_contains(o.flags, 'low_similarity') THEN 'source_low'
               WHEN o.method IN ('source', 'source_remapped') THEN 'source_random'
               WHEN o.method = 'label'
                    AND list_contains(o.flags, 'label_ambiguous') THEN 'label_ambiguous'
               WHEN o.method = 'label' THEN 'label_random'
               WHEN o.method = 'unresolved' THEN 'unresolved'
               WHEN o.method = 'embedding' THEN 'embedding'
               ELSE 'other'
             END AS stratum
      FROM ad_occupations o
      JOIN ads a ON a.id = o.ad_id
      JOIN occupations_assignments g ON g.ad_id = o.ad_id
      LEFT JOIN ad_documents d ON d.ad_id = o.ad_id
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY stratum ORDER BY md5(ad_id)) AS rn
      FROM base
    )
    SELECT ad_id, stratum, method, flags, concept_id, source_concept_id, confidence,
           headline, coalesce(text, brief_description) AS text, enrichment_label
    FROM ranked
    WHERE (stratum = 'source_random' AND rn <= 100)
       OR (stratum = 'source_low' AND rn <= 50)
       OR (stratum = 'label_random' AND rn <= 75)
       OR (stratum = 'label_ambiguous' AND rn <= 25)
       OR (stratum = 'unresolved' AND rn <= 25)
       OR (stratum = 'embedding' AND rn <= 25)
    ORDER BY stratum, ad_id
  `);
  const rows: SampleRow[] = sampleReader.getRows().map((row) => ({
    ad_id: String(row[0]),
    stratum: String(row[1]),
    method: String(row[2]),
    flags: listItems(row[3]),
    concept_id: nullable(row[4]),
    source_concept_id: nullable(row[5]),
    confidence: row[6] === null ? null : Number(row[6]),
    headline: String(row[7] ?? ''),
    text: nullable(row[8]),
    enrichment_label: nullable(row[9]),
    enrichment_concept_id: null,
    similarity: null,
    knn: [],
  }));
  console.log('sample rows:', rows.length);
  const byStratum = new Map<string, number>();
  for (const row of rows) {
    byStratum.set(row.stratum, (byStratum.get(row.stratum) ?? 0) + 1);
  }
  console.log('strata:', Object.fromEntries(byStratum));

  const conceptReader = await db.connection.runAndReadAll(`
    SELECT concept_id, preferred_label, definition, deprecated, replaced_by,
           ssyk_lvl4, ssyk_label, isco_lvl4, isco_label, occupation_field,
           occupation_field_id
    FROM occupations_concepts
  `);
  const concepts: ConceptInfo[] = conceptReader.getRows().map((row) => ({
    conceptId: String(row[0]),
    preferredLabel: String(row[1]),
    definition: nullable(row[2]),
    deprecated: row[3] === true,
    replacedBy: nullable(row[4]),
    ssykLvl4: nullable(row[5]),
    ssykLabel: nullable(row[6]),
    iscoLvl4: nullable(row[7]),
    iscoLabel: nullable(row[8]),
    occupationField: nullable(row[9]),
    occupationFieldId: nullable(row[10]),
  }));
  const conceptMap = new Map(concepts.map((concept) => [concept.conceptId, concept]));

  const termReader = await db.connection.runAndReadAll(
    'SELECT concept_id, term, kind FROM occupations_terms',
  );
  const terms: TermRow[] = termReader.getRows().map((row) => ({
    conceptId: String(row[0]),
    term: String(row[1]),
    kind: String(row[2]) as TermRow['kind'],
  }));
  const relationReader = await db.connection.runAndReadAll(
    "SELECT from_id, relation, to_id FROM occupations_relations WHERE relation = 'substituted_by'",
  );
  const relations: RelationRow[] = relationReader.getRows().map((row) => ({
    fromId: String(row[0]),
    relation: 'substituted_by',
    toId: String(row[2]),
  }));
  const index = buildTaxonomyIndex(concepts, terms, relations);

  await mkdir(OUT_DIR, { recursive: true });
  const idFile = path.join(OUT_DIR, 'sample-ids.ndjson');
  await writeFile(
    idFile,
    rows.map((row) => JSON.stringify({ ad_id: row.ad_id })).join('\n') + '\n',
  );
  await db.connection.run(
    `CREATE OR REPLACE TEMP TABLE gold_sample AS
     SELECT * FROM read_json($path, format = 'newline_delimited',
                             columns = { ad_id: 'VARCHAR' })`,
    { path: idFile },
  );
  const knnReader = await db.connection.runAndReadAll(`
    WITH ranked AS (
      SELECT s.ad_id, c.concept_id,
             list_cosine_similarity(e.vector, c.vector) AS score,
             row_number() OVER (
               PARTITION BY s.ad_id
               ORDER BY list_cosine_similarity(e.vector, c.vector) DESC
             ) AS rk
      FROM gold_sample s
      JOIN occupations_embeddings e ON e.ad_id = s.ad_id
      CROSS JOIN occupations_concept_embeddings c
    )
    SELECT ad_id, concept_id, score FROM ranked WHERE rk <= 5
  `);
  const knn = new Map<string, Array<{ id: string; score: number }>>();
  for (const [adId, conceptId, score] of knnReader.getRows()) {
    const list = knn.get(String(adId)) ?? [];
    list.push({ id: String(conceptId), score: Number(score) });
    knn.set(String(adId), list);
  }

  const simReader = await db.connection.runAndReadAll(`
    SELECT o.ad_id, list_cosine_similarity(e.vector, c.vector) AS sim
    FROM ad_occupations o
    JOIN occupations_embeddings e ON e.ad_id = o.ad_id
    JOIN occupations_concept_embeddings c ON c.concept_id = o.concept_id
    JOIN gold_sample s ON s.ad_id = o.ad_id
    WHERE o.concept_id IS NOT NULL
  `);
  const similarity = new Map<string, number>();
  for (const [adId, sim] of simReader.getRows()) {
    similarity.set(String(adId), Number(sim));
  }

  const batches: BatchAd[][] = Array.from({ length: Math.ceil(rows.length / BATCH_SIZE) }, () => []);
  for (const row of rows) {
    row.knn = knn.get(row.ad_id) ?? [];
    row.similarity = similarity.get(row.ad_id) ?? null;

    const candidates = new Map<string, Candidate>();
    const add = (conceptId: string | null): void => {
      if (conceptId === null || candidates.has(conceptId)) {
        return;
      }
      const concept = conceptMap.get(conceptId);
      if (concept === undefined || concept.deprecated) {
        return;
      }
      candidates.set(conceptId, {
        id: conceptId,
        label: concept.preferredLabel,
        ssyk: concept.ssykLvl4,
      });
    };
    add(row.concept_id);
    add(row.source_concept_id);
    if (row.enrichment_label !== null) {
      const match = matchText(index, row.enrichment_label);
      row.enrichment_concept_id = match?.conceptId ?? null;
      add(row.enrichment_concept_id);
    }
    for (const neighbour of row.knn) {
      add(neighbour.id);
    }

    const batchIndex = batches.findIndex((batch) => batch.length < BATCH_SIZE);
    batches[batchIndex === -1 ? batches.length : batchIndex].push({
      ad_id: row.ad_id,
      headline: row.headline,
      text: (row.text ?? '').slice(0, 800),
      candidates: [...candidates.values()],
    });
  }

  await writeFile(SAMPLE_PATH, JSON.stringify(rows, null, 2));
  const evaluationDir = path.join(process.cwd(), 'evaluation');
  await mkdir(evaluationDir, { recursive: true });
  const sanitized = rows.map((row) => ({
    ad_id: row.ad_id,
    stratum: row.stratum,
    method: row.method,
    flags: row.flags,
    concept_id: row.concept_id,
    source_concept_id: row.source_concept_id,
    confidence: row.confidence,
    similarity: row.similarity,
    knn: row.knn,
    enrichment_concept_id: row.enrichment_concept_id,
  }));
  await writeFile(
    path.join(evaluationDir, 'occupations-sample.json'),
    JSON.stringify(sanitized, null, 2) + '\n',
  );
  for (let index = 0; index < batches.length; index++) {
    await writeFile(
      path.join(OUT_DIR, `batch-${index + 1}.json`),
      JSON.stringify(batches[index], null, 2),
    );
  }
  console.log('batches:', batches.length, 'output:', OUT_DIR);
} finally {
  db.close();
}
