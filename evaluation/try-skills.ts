import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';
import {
  buildSkillIndex,
  extractSkills,
} from '../src/stages/requirements/skills.ts';
import {
  skillCatalogHash,
  type SkillCatalog,
  type SkillConceptRow,
  type SkillTermRow,
} from '../src/stages/requirements/taxonomy.ts';

interface SampleRow {
  ad_id: string;
  stratum: string;
  text_chars: number;
}

interface AdRow {
  ad_id: string;
  headline: string;
  brief: string;
  text: string;
  enrichment: unknown;
}

const samples: SampleRow[] = JSON.parse(
  await readFile(
    path.join(process.cwd(), 'evaluation', 'skills-sample.json'),
    'utf8',
  ),
);
const ids = samples.map((sample) => `'${sample.ad_id}'`).join(', ');
const db = await openDb({
  path: dbPath(),
  readOnly: true,
});
const ads = new Map<string, AdRow>();
let catalog: SkillCatalog;
try {
  const adReader = await db.connection.runAndReadAll(`
    SELECT a.id, a.headline, a.brief_description,
           coalesce(nullif(d.text, ''), '') AS text,
           a.text_enrichments_results
    FROM ads a
    LEFT JOIN ad_documents d ON d.ad_id = a.id
    WHERE a.id IN (${ids})
  `);
  for (const row of adReader.getRows()) {
    ads.set(String(row[0]), {
      ad_id: String(row[0]),
      headline: String(row[1] ?? ''),
      brief: String(row[2] ?? ''),
      text: String(row[3] ?? ''),
      enrichment: row[4],
    });
  }

  const conceptReader = await db.connection.runAndReadAll(`
    SELECT concept_id, preferred_label, definition, deprecated, replaced_by
    FROM skill_concepts
  `);
  const concepts: SkillConceptRow[] = conceptReader.getRows().map((row) => ({
    concept_id: String(row[0]),
    preferred_label: String(row[1]),
    definition: row[2] === null ? null : String(row[2]),
    deprecated: row[3] === true,
    replaced_by: row[4] === null ? null : String(row[4]),
  }));
  const termReader = await db.connection.runAndReadAll(`
    SELECT concept_id, term, kind, normalized FROM skill_terms
  `);
  const terms: SkillTermRow[] = termReader.getRows().map((row) => ({
    concept_id: String(row[0]),
    term: String(row[1]),
    kind: String(row[2]) as SkillTermRow['kind'],
    normalized: String(row[3]),
  }));
  catalog = {
    concepts,
    terms,
    pages: 0,
    fetchedAt: '',
    source: 'database',
    hash: skillCatalogHash(concepts, terms),
  };
} finally {
  db.close();
}

const index = buildSkillIndex(catalog);
const predictions: Array<{
  ad_id: string;
  skill_id: string;
  label: string;
  status: string;
}> = [];
for (const sample of samples) {
  const ad = ads.get(sample.ad_id);
  if (ad === undefined) {
    throw new Error(`missing ad ${sample.ad_id}`);
  }
  const extraction = extractSkills(
    {
      headline: ad.headline,
      briefDescription: ad.brief,
      documentText: ad.text,
      enrichment: ad.enrichment,
    },
    index,
  );
  for (const skill of extraction.skills) {
    predictions.push({
      ad_id: sample.ad_id,
      skill_id: skill.skillId,
      label: skill.label,
      status: skill.status,
    });
  }
}

const output = process.argv[2] ?? '/tmp/opencode/skills-predictions.json';
await writeFile(output, JSON.stringify(predictions, null, 2) + '\n');
console.log('predictions:', predictions.length, output);
