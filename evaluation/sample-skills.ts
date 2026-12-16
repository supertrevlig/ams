import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';

const OUT_DIR = '/tmp/opencode/skills-gold';
const BATCH_SIZE = 50;
const TEXT_CHARS = 5_000;
const PER_STRATUM = 50;

interface SampleRow {
  ad_id: string;
  stratum: string;
  headline: string;
  text: string;
}

interface BatchAd {
  ad_id: string;
  stratum: string;
  headline: string;
  text: string;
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
        lower(coalesce(nullif(d.text, ''), a.brief_description, '')) AS body
      FROM ads a
      LEFT JOIN ad_documents d ON d.ad_id = a.id
    ), flagged AS (
      SELECT
        *,
        regexp_matches(regexp_replace(body, 'javascript', ' ', 'g'), '\\bjava\\b') AS java,
        regexp_matches(body, '\\bpython\\b') AS python,
        regexp_matches(body, 'c#|c\\+\\+') AS c_family,
        regexp_matches(body,
          'javascript|typescript|react\\b|angular|vue\\b|node\\.?js|frontend|front-end'
        ) AS frontend,
        regexp_matches(body,
          'golang|(?:\\bgo\\b.{0,80}(?:utveckl|programmer|backend|api|mikrotjanst|kubernetes|docker))|(?:(?:utveckl|programmer|backend|api).{0,80}\\bgo\\b)|(?:\\bscala\\b.{0,80}(?:programmer|utveckl|spark|akka|funktionell))|(?:(?:programmer|utveckl|spark|akka|funktionell).{0,80}\\bscala\\b)|\\bkotlin\\b'
        ) AS ambiguous,
        regexp_matches(body, '\\bdocker\\b') AS docker
      FROM base
    ), assigned AS (
      SELECT
        *,
        CASE
          WHEN java THEN 'java'
          WHEN python THEN 'python'
          WHEN c_family THEN 'c_family'
          WHEN frontend THEN 'frontend'
          WHEN ambiguous THEN 'ambiguous'
          WHEN docker THEN 'docker'
          ELSE NULL
        END AS stratum
      FROM flagged
    ), ranked AS (
      SELECT
        *,
        row_number() OVER (PARTITION BY stratum ORDER BY md5(id)) AS rn
      FROM assigned
      WHERE stratum IS NOT NULL
    )
    SELECT id, stratum, headline, left(body, ${TEXT_CHARS}) AS text
    FROM ranked
    WHERE
      (stratum IN ('java', 'python', 'c_family', 'frontend') AND rn <= 50)
      OR (stratum IN ('ambiguous', 'docker') AND rn <= 25)
    ORDER BY
      CASE stratum
        WHEN 'java' THEN 1
        WHEN 'python' THEN 2
        WHEN 'c_family' THEN 3
        WHEN 'frontend' THEN 4
        WHEN 'ambiguous' THEN 5
        ELSE 6
      END,
      md5(id)
  `);

  const rows: SampleRow[] = reader.getRows().map((row) => ({
    ad_id: String(row[0]),
    stratum: String(row[1]),
    headline: String(row[2] ?? ''),
    text: String(row[3] ?? ''),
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
  const sanitized = rows.map((row) => ({
    ad_id: row.ad_id,
    stratum: row.stratum,
    text_chars: row.text.length,
  }));
  await writeFile(
    path.join(process.cwd(), 'evaluation', 'skills-sample.json'),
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
