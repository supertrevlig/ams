import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';

const EVAL_DIR = path.join(process.cwd(), 'evaluation');
const OUTPUT_DIR = process.env.EVAL_OUTPUT_DIR ?? EVAL_DIR;

interface SampleRow {
  ad_id: string;
  stratum: string;
  occupation_field: string | null;
  headline: string;
  text: string;
}

interface GoldRow {
  ad_id: string;
  stratum: string;
  experience_required: boolean | null;
  experience_min_years: number | null;
  experience_max_years: number | null;
  education_level: string | null;
  education_required: boolean | null;
  license_required: boolean | null;
  license_codes: string[];
  languages: Array<{ code: string; level: string }>;
  entry_level: boolean;
  note: string;
}

interface Prediction {
  ad_id: string;
  requirements_stated: boolean;
  entry_level: boolean;
  experience_required: boolean | null;
  experience_min_years: number | null;
  experience_max_years: number | null;
  education_level: string | null;
  education_required: boolean | null;
  license_required: boolean | null;
  license_codes: string[];
  certifications: string[];
  languages: Array<{ code: string; level: string }>;
}

interface BinaryScore {
  gold: number;
  predicted: number;
  tp: number;
  fp: number;
  fn: number;
  tn: number;
  precision: number;
  recall: number;
  f1: number;
}

const samples: SampleRow[] = JSON.parse(
  await readFile(path.join(EVAL_DIR, 'requirements-sample.json'), 'utf8'),
);
const goldText = await readFile(
  path.join(EVAL_DIR, 'requirements-gold.tsv'),
  'utf8',
);

const HEADER = [
  'ad_id',
  'stratum',
  'experience_required',
  'experience_min_years',
  'experience_max_years',
  'education_level',
  'education_required',
  'license_required',
  'license_codes',
  'languages',
  'entry_level',
  'note',
];

function parseBoolean(value: string): boolean | null {
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'unknown' || value === '') return null;
  throw new Error(`invalid boolean: ${value}`);
}

function parseInteger(value: string): number | null {
  if (value === '-' || value === '') return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) {
    throw new Error(`invalid integer: ${value}`);
  }
  return parsed;
}

function parseCodes(value: string): string[] {
  if (value === '-' || value === '') return [];
  return value
    .split(',')
    .map((code) => code.trim().toUpperCase())
    .filter((code) => code !== '');
}

function parseLanguages(value: string): Array<{ code: string; level: string }> {
  if (value === '-' || value === '') return [];
  return value.split(';').map((entry) => {
    const [code, level] = entry.split(':');
    return { code: code.trim().toLowerCase(), level: (level ?? 'unspecified').trim() };
  });
}

const lines = goldText.trimEnd().split('\n');
const header = lines[0].split('\t');
if (header.length !== HEADER.length || header.some((name, i) => name !== HEADER[i])) {
  throw new Error(`unexpected gold header: ${lines[0]}`);
}
const goldRows: GoldRow[] = lines.slice(1).map((line) => {
  const fields = line.split('\t');
  if (fields.length !== HEADER.length) {
    throw new Error(`expected ${HEADER.length} fields, got ${fields.length}: ${line}`);
  }
  return {
    ad_id: fields[0],
    stratum: fields[1],
    experience_required: parseBoolean(fields[2]),
    experience_min_years: parseInteger(fields[3]),
    experience_max_years: parseInteger(fields[4]),
    education_level: fields[5] === 'unknown' || fields[5] === '' ? null : fields[5],
    education_required: parseBoolean(fields[6]),
    license_required: parseBoolean(fields[7]),
    license_codes: parseCodes(fields[8]),
    languages: parseLanguages(fields[9]),
    entry_level: parseBoolean(fields[10]) ?? false,
    note: fields[11] ?? '',
  };
});

const goldById = new Map<string, GoldRow>();
for (const row of goldRows) {
  if (goldById.has(row.ad_id)) {
    throw new Error(`duplicate gold row for ${row.ad_id}`);
  }
  goldById.set(row.ad_id, row);
}
const missing = samples.filter((sample) => !goldById.has(sample.ad_id));
if (missing.length > 0) {
  throw new Error(`missing gold rows for ${missing.length} ads: ${missing[0].ad_id}`);
}
if (samples.length !== 300 || goldRows.length !== 300) {
  throw new Error(
    `expected 300 samples and gold rows, got ${samples.length} and ${goldRows.length}`,
  );
}
for (const sample of samples) {
  const gold = goldById.get(sample.ad_id)!;
  if (gold.stratum !== sample.stratum) {
    throw new Error(`stratum mismatch for ${sample.ad_id}`);
  }
}

function jsonArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === 'object' && Array.isArray((value as { items?: unknown }).items)) {
    return (value as { items: unknown[] }).items;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed: unknown = JSON.parse(value);
    return jsonArray(parsed);
  }
  return [];
}

const predictionById = new Map<string, Prediction>();
const predictionsPath = process.env.REQUIREMENTS_PREDICTIONS;
if (predictionsPath !== undefined) {
  const predictions: Prediction[] = JSON.parse(await readFile(predictionsPath, 'utf8'));
  for (const prediction of predictions) {
    predictionById.set(prediction.ad_id, prediction);
  }
} else {
const db = await openDb({
  path: dbPath(),
  readOnly: true,
});
try {
  const reader = await db.connection.runAndReadAll(`
    SELECT ad_id, requirements_stated, entry_level, experience_required,
           experience_min_years, experience_max_years, education_level,
           education_required, license_required, license_codes,
           certifications, languages
    FROM ad_requirements
  `);
  for (const row of reader.getRows()) {
    const adId = String(row[0]);
    predictionById.set(adId, {
      ad_id: adId,
      requirements_stated: row[1] === true,
      entry_level: row[2] === true,
      experience_required: row[3] === null ? null : row[3] === true,
      experience_min_years: row[4] === null ? null : Number(row[4]),
      experience_max_years: row[5] === null ? null : Number(row[5]),
      education_level: row[6] === null ? null : String(row[6]),
      education_required: row[7] === null ? null : row[7] === true,
      license_required: row[8] === null ? null : row[8] === true,
      license_codes: jsonArray(row[9]).map(String),
      certifications: jsonArray(row[10]).map(String),
      languages: jsonArray(row[11]).map((entry) => ({
        code: String((entry as { code?: string }).code ?? '').toLowerCase(),
        level: String((entry as { level?: string }).level ?? 'unspecified'),
      })),
    });
  }
} finally {
  db.close();
}
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function binaryScore(
  rows: Array<{ gold: boolean; predicted: boolean }>,
): BinaryScore {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const row of rows) {
    if (row.gold && row.predicted) tp += 1;
    else if (row.gold) fn += 1;
    else if (row.predicted) fp += 1;
    else tn += 1;
  }
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    gold: tp + fn,
    predicted: tp + fp,
    tp,
    fp,
    fn,
    tn,
    precision: round(precision),
    recall: round(recall),
    f1: round(ratio(2 * precision * recall, precision + recall)),
  };
}

function entryRows(rows: GoldRow[]): Array<{ gold: boolean; predicted: boolean }> {
  return rows.map((gold) => ({
    gold: gold.entry_level,
    predicted: predictionById.get(gold.ad_id)?.entry_level ?? false,
  }));
}

function experienceRows(
  rows: GoldRow[],
): Array<{ gold: boolean; predicted: boolean }> {
  return rows.map((gold) => ({
    gold: gold.experience_required === true,
    predicted: predictionById.get(gold.ad_id)?.experience_required === true,
  }));
}

function educationRequiredRows(
  rows: GoldRow[],
): Array<{ gold: boolean; predicted: boolean }> {
  return rows.map((gold) => ({
    gold: gold.education_required === true,
    predicted: predictionById.get(gold.ad_id)?.education_required === true,
  }));
}

function predictedLicense(prediction: Prediction | undefined): boolean {
  return (
    prediction?.license_required === true ||
    (prediction?.certifications.length ?? 0) > 0
  );
}

function licenseRows(
  rows: GoldRow[],
): Array<{ gold: boolean; predicted: boolean }> {
  return rows.map((gold) => ({
    gold: gold.license_required === true,
    predicted: predictedLicense(predictionById.get(gold.ad_id)),
  }));
}

const stratumNames = ['no_requirement', 'explicit', 'no_section'];
const overall = {
  experienceRequired: binaryScore(experienceRows(goldRows)),
  educationRequired: binaryScore(educationRequiredRows(goldRows)),
  licenseRequired: binaryScore(licenseRows(goldRows)),
  entryLevel: binaryScore(entryRows(goldRows)),
};

const byStratum: Record<
  string,
  {
    n: number;
    experienceRequired: BinaryScore;
    educationRequired: BinaryScore;
    licenseRequired: BinaryScore;
    entryLevel: BinaryScore;
  }
> = {};
for (const stratum of stratumNames) {
  const rows = goldRows.filter((row) => row.stratum === stratum);
  byStratum[stratum] = {
    n: rows.length,
    experienceRequired: binaryScore(experienceRows(rows)),
    educationRequired: binaryScore(educationRequiredRows(rows)),
    licenseRequired: binaryScore(licenseRows(rows)),
    entryLevel: binaryScore(entryRows(rows)),
  };
}

let educationExact = 0;
let educationScorable = 0;
let yearsMinExact = 0;
let yearsMinScorable = 0;
let yearsMinAbsoluteError = 0;
let licenseCodesExact = 0;
let licenseCodesScorable = 0;
let entryViolations = 0;
const errors: Array<{
  ad_id: string;
  stratum: string;
  field: string;
  gold: unknown;
  predicted: unknown;
  note: string;
}> = [];
function recordError(
  gold: GoldRow,
  field: string,
  goldValue: unknown,
  predictedValue: unknown,
): void {
  errors.push({
    ad_id: gold.ad_id,
    stratum: gold.stratum,
    field,
    gold: goldValue,
    predicted: predictedValue,
    note: gold.note,
  });
}

for (const gold of goldRows) {
  const predicted = predictionById.get(gold.ad_id);
  if ((gold.experience_required === true) !== (predicted?.experience_required === true)) {
    recordError(
      gold,
      'experience_required',
      gold.experience_required,
      predicted?.experience_required ?? null,
    );
  }
  if (
    gold.experience_required === true &&
    gold.experience_min_years !== null &&
    predicted?.experience_min_years !== gold.experience_min_years
  ) {
    recordError(
      gold,
      'experience_min_years',
      gold.experience_min_years,
      predicted?.experience_min_years ?? null,
    );
  }
  if ((gold.education_required === true) !== (predicted?.education_required === true)) {
    recordError(
      gold,
      'education_required',
      gold.education_required,
      predicted?.education_required ?? null,
    );
  }
  if ((gold.license_required === true) !== predictedLicense(predicted)) {
    recordError(
      gold,
      'license_required',
      gold.license_required,
      predicted?.license_required === true
        ? true
        : predicted?.certifications ?? [],
    );
  }
  if (gold.entry_level !== (predicted?.entry_level ?? false)) {
    recordError(gold, 'entry_level', gold.entry_level, predicted?.entry_level ?? false);
  }

  const goldEducation = gold.education_level ?? 'unknown';
  const predictedEducation = predicted?.education_level ?? 'unknown';
  if (goldEducation !== predictedEducation) {
    recordError(gold, 'education_level', goldEducation, predictedEducation);
  }
  if (goldEducation !== 'unknown') {
    educationScorable += 1;
    if (goldEducation === predictedEducation) {
      educationExact += 1;
    }
  }

  if (gold.experience_required === true) {
    yearsMinScorable += 1;
    const goldMin = gold.experience_min_years;
    const predictedMin = predicted?.experience_min_years ?? null;
    if (goldMin === null && predictedMin === null) {
      yearsMinExact += 1;
    } else if (goldMin !== null && predictedMin === goldMin) {
      yearsMinExact += 1;
    }
    if (goldMin !== null) {
      yearsMinAbsoluteError += Math.abs(goldMin - (predictedMin ?? 0));
    }
  }

  if (gold.license_codes.length > 0) {
    licenseCodesScorable += 1;
    const predictedCodes = predicted?.license_codes ?? [];
    if (
      predictedCodes.length === gold.license_codes.length &&
      predictedCodes.every((code) => gold.license_codes.includes(code))
    ) {
      licenseCodesExact += 1;
    }
  }

  if (
    (gold.license_required === true || gold.education_required === true) &&
    predicted?.entry_level === true
  ) {
    entryViolations += 1;
  }
}

const gates = [
  {
    name: 'entry-level precision >= 0.80',
    value: overall.entryLevel.precision,
    pass: overall.entryLevel.precision >= 0.8,
  },
  {
    name: 'entry-level recall >= 0.50',
    value: overall.entryLevel.recall,
    pass: overall.entryLevel.recall >= 0.5,
  },
  {
    name: 'experience-required precision >= 0.85',
    value: overall.experienceRequired.precision,
    pass: overall.experienceRequired.precision >= 0.85,
  },
  {
    name: 'no entry-level with required license or degree',
    value: entryViolations,
    pass: entryViolations === 0,
  },
];

const metrics = {
  sample: {
    ads: goldRows.length,
    strata: Object.fromEntries(
      stratumNames.map((stratum) => [
        stratum,
        goldRows.filter((row) => row.stratum === stratum).length,
      ]),
    ),
  },
  overall,
  byStratum,
  accuracy: {
    educationLevel: {
      scorable: educationScorable,
      exact: educationExact,
      rate: round(ratio(educationExact, educationScorable)),
    },
    experienceMinYears: {
      scorable: yearsMinScorable,
      exact: yearsMinExact,
      rate: round(ratio(yearsMinExact, yearsMinScorable)),
      meanAbsoluteError: round(ratio(yearsMinAbsoluteError, yearsMinScorable)),
    },
    licenseCodes: {
      scorable: licenseCodesScorable,
      exact: licenseCodesExact,
      rate: round(ratio(licenseCodesExact, licenseCodesScorable)),
    },
    entryLevelViolations: entryViolations,
  },
  gates,
};

await writeFile(
  path.join(OUTPUT_DIR, 'requirements-metrics.json'),
  JSON.stringify(metrics, null, 2) + '\n',
);
await writeFile(
  path.join(OUTPUT_DIR, 'requirements-errors.json'),
  JSON.stringify(errors, null, 2) + '\n',
);

console.log(JSON.stringify(metrics, null, 2));
const failed = gates.filter((gate) => !gate.pass);
if (failed.length > 0) {
  console.error(`failed gates: ${failed.map((gate) => gate.name).join(', ')}`);
  process.exitCode = 1;
}
