import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';

const OUT_DIR = '/tmp/opencode/requirements-gold';
const BATCH_SIZE = 50;
const TEXT_CHARS = 5_000;
const SAMPLE_SIZE = 300;

interface SampleRow {
  ad_id: string;
  stratum: 'no_requirement' | 'explicit' | 'no_section';
  occupation_field: string | null;
  headline: string;
  text: string;
}

interface BatchAd {
  ad_id: string;
  stratum: string;
  occupation_field: string | null;
  headline: string;
  text: string;
}

function nullable(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

const db = await openDb({
  path: dbPath(),
  readOnly: true,
});

try {
  const reader = await db.connection.runAndReadAll(`
    WITH base AS (
      SELECT
        a.id,
        a.headline,
        coalesce(nullif(d.text, ''), a.brief_description, '') AS body,
        c.occupation_field
      FROM ads a
      LEFT JOIN ad_documents d ON d.ad_id = a.id
      LEFT JOIN ad_occupations o ON o.ad_id = a.id
      LEFT JOIN occupation_concepts c ON c.concept_id = o.concept_id
    ), folded AS (
      SELECT *, strip_accents(lower(body)) AS text FROM base
    ), flagged AS (
      SELECT
        *,
        regexp_matches(text,
          'ingen (relevant )?erfarenhet|utan (relevant )?erfarenhet|erfarenhet (ar|ar) (inte|inget) krav|inga krav pa erfarenhet|ingen utbildning|utan utbildning|utbildning (ar|ar) (inte|inget) krav|vi utbildar|no (prior )?experience|without (prior )?experience|experience (is )?not required'
        ) AS no_requirement,
        regexp_matches(text,
          '[0-9]+ (ars|ar) (erfarenhet|erfaren)|minst [0-9]+ ar|[0-9]+\\+ ar|korkort|gymnasie|hogskol|universitet|examen|legitimation|certifiering|yrkesutbildning|erfarenhet av'
        ) AS explicit_requirement
      FROM folded
    ), assigned AS (
      SELECT
        *,
        CASE
          WHEN no_requirement THEN 'no_requirement'
          WHEN explicit_requirement THEN 'explicit'
          WHEN NOT regexp_matches(text,
            'krav|kvalifikation|meriterande|korkort|legitimation|certifiering|soker dig som|vi soker'
          ) THEN 'no_section'
          ELSE 'other'
        END AS stratum
      FROM flagged
    ), ranked AS (
      SELECT
        *,
        row_number() OVER (PARTITION BY stratum ORDER BY md5(id)) AS stratum_rank,
        row_number() OVER (
          PARTITION BY stratum, coalesce(occupation_field, 'unknown')
          ORDER BY md5(id)
        ) AS field_rank
      FROM assigned
      WHERE stratum <> 'other'
    )
    SELECT id, stratum, occupation_field, headline, left(body, ${TEXT_CHARS}) AS text
    FROM ranked
    WHERE (stratum = 'no_requirement' AND stratum_rank <= 100)
       OR (stratum = 'explicit' AND stratum_rank <= 100)
       OR (stratum = 'no_section' AND field_rank <= 5)
    ORDER BY
      CASE stratum
        WHEN 'no_requirement' THEN 1
        WHEN 'explicit' THEN 2
        ELSE 3
      END,
      md5(id)
    LIMIT ${SAMPLE_SIZE}
  `);

  const rows: SampleRow[] = reader.getRows().map((row) => ({
    ad_id: String(row[0]),
    stratum: String(row[1]) as SampleRow['stratum'],
    occupation_field: nullable(row[2]),
    headline: String(row[3] ?? ''),
    text: String(row[4] ?? ''),
  }));

  const byStratum = new Map<string, number>();
  for (const row of rows) {
    byStratum.set(row.stratum, (byStratum.get(row.stratum) ?? 0) + 1);
  }
  console.log('sample rows:', rows.length);
  console.log('strata:', Object.fromEntries(byStratum));

  const ids = new Set(rows.map((row) => row.ad_id));
  if (ids.size !== rows.length) {
    throw new Error('duplicate ad ids in sample');
  }

  await mkdir(OUT_DIR, { recursive: true });
  await mkdir(path.join(process.cwd(), 'evaluation'), { recursive: true });
  // The committed sample carries ids and strata only; ad text stays in the
  // database and in the temporary annotation batches.
  const sanitized = rows.map((row) => ({
    ad_id: row.ad_id,
    stratum: row.stratum,
    occupation_field: row.occupation_field,
    text_chars: row.text.length,
  }));
  await writeFile(
    path.join(process.cwd(), 'evaluation', 'requirements-sample.json'),
    JSON.stringify(sanitized, null, 2) + '\n',
  );

  const batches: BatchAd[][] = Array.from(
    { length: Math.ceil(rows.length / BATCH_SIZE) },
    () => [],
  );
  rows.forEach((row, index) => {
    batches[Math.floor(index / BATCH_SIZE)].push({
      ad_id: row.ad_id,
      stratum: row.stratum,
      occupation_field: row.occupation_field,
      headline: row.headline,
      text: row.text,
    });
  });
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
