import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';
import { extractRequirements } from '../src/stages/requirements/requirements.ts';

interface SampleRow {
  ad_id: string;
  stratum: string;
  occupation_field: string | null;
  text_chars: number;
}

interface AdText {
  ad_id: string;
  headline: string;
  text: string;
}

const samples: SampleRow[] = JSON.parse(
  await readFile(
    path.join(process.cwd(), 'evaluation', 'requirements-sample.json'),
    'utf8',
  ),
);
const ids = samples.map((sample) => `'${sample.ad_id}'`).join(', ');
const db = await openDb({
  path: dbPath(),
  readOnly: true,
});
const texts = new Map<string, AdText>();
try {
  const reader = await db.connection.runAndReadAll(`
    SELECT a.id, a.headline,
           coalesce(nullif(d.text, ''), a.brief_description, '') AS text
    FROM ads a
    LEFT JOIN ad_documents d ON d.ad_id = a.id
    WHERE a.id IN (${ids})
  `);
  for (const row of reader.getRows()) {
    texts.set(String(row[0]), {
      ad_id: String(row[0]),
      headline: String(row[1] ?? ''),
      text: String(row[2] ?? ''),
    });
  }
} finally {
  db.close();
}

const output = process.argv[2] ?? '/tmp/opencode/requirements-predictions.json';
const predictions = samples.map((sample) => {
  const ad = texts.get(sample.ad_id);
  if (ad === undefined) {
    throw new Error(`missing ad text for ${sample.ad_id}`);
  }
  const extraction = extractRequirements({
    headline: ad.headline,
    briefDescription: null,
    documentText: ad.text,
  });
  return {
    ad_id: sample.ad_id,
    requirements_stated: extraction.requirementsStated,
    entry_level: extraction.entryLevel,
    experience_required: extraction.experienceRequired,
    experience_min_years: extraction.experienceMinYears,
    experience_max_years: extraction.experienceMaxYears,
    education_level: extraction.educationLevel,
    education_required: extraction.educationRequired,
    license_required: extraction.licenseRequired,
    license_codes: extraction.licenseCodes,
    certifications: extraction.certifications,
    languages: extraction.languages.map((language) => ({
      code: language.language,
      level: language.level,
    })),
  };
});
await writeFile(output, JSON.stringify(predictions, null, 2) + '\n');
console.log('predictions:', predictions.length, output);
