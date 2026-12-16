import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openDb } from '../src/db.ts';
import { dbPath } from '../src/paths.ts';

const EVAL_DIR = path.join(process.cwd(), 'evaluation');
const OUTPUT_DIR = process.env.EVAL_OUTPUT_DIR ?? EVAL_DIR;

interface SampleRow {
  ad_id: string;
  stratum: string;
  text_chars: number;
}

interface GoldRow {
  ad_id: string;
  stratum: string;
  present: boolean;
  status: 'required' | 'preferred' | 'mentioned' | 'absent';
  canonical: string[];
  note: string;
}

interface Predicted {
  status: 'required' | 'preferred' | 'mentioned';
  labels: string[];
}

const FAMILY_LABELS: Record<string, string[]> = {
  java: [
    'Java, programmeringsspråk',
    'Java Enterprise Edition, programmeringsspråk',
    'Java Standard Edition, programmeringsspråk',
    'Java Micro Edition/JME',
    'Java Server Pages (JSP), programmeringsspråk',
  ],
  python: ['Python, programmeringsspråk'],
  c_family: [
    'C#, programmeringsspråk',
    'C++, programmeringsspråk',
    'C, programmeringsspråk',
    'C++ Builder, programmeringsverktyg',
  ],
  frontend: [
    'JavaScript, programmeringsspråk',
    'TypeScript, programmeringsspråk',
    'React',
    'React programmeringsspråk',
    'React native, programmeringsspråk',
    'Angular, programmeringsspråk',
    'Vue, programmeringsspråk',
    'Node, exekveringsmiljö',
  ],
  ambiguous: [
    'Go, programmeringsspråk',
    'R, programmeringsspråk',
    'Scala, programmeringsspråk',
    'Kotlin, programmeringsspråk',
  ],
  docker: ['Docker, container-plattform'],
};

const STATUS_RANK: Record<string, number> = {
  required: 3,
  preferred: 2,
  mentioned: 1,
  absent: 0,
};

const samples: SampleRow[] = JSON.parse(
  await readFile(path.join(EVAL_DIR, 'skills-sample.json'), 'utf8'),
);
const goldText = await readFile(path.join(EVAL_DIR, 'skills-gold.tsv'), 'utf8');
const HEADER = ['ad_id', 'stratum', 'present', 'status', 'canonical', 'note'];
const lines = goldText.trimEnd().split('\n');
const header = lines[0].split('\t');
if (header.length !== HEADER.length || header.some((name, i) => name !== HEADER[i])) {
  throw new Error(`unexpected gold header: ${lines[0]}`);
}
const validStatus = new Set(['required', 'preferred', 'mentioned', 'absent']);
const goldRows: GoldRow[] = lines.slice(1).map((line) => {
  const fields = line.split('\t');
  if (fields.length !== HEADER.length) {
    throw new Error(`expected ${HEADER.length} fields, got ${fields.length}: ${line}`);
  }
  const status = fields[3];
  if (!validStatus.has(status)) {
    throw new Error(`invalid status: ${status}`);
  }
  const present = fields[2] === 'true';
  if (present !== (status !== 'absent')) {
    throw new Error(`present/status mismatch for ${fields[0]}`);
  }
  return {
    ad_id: fields[0],
    stratum: fields[1],
    present,
    status: status as GoldRow['status'],
    canonical:
      fields[4] === '-' || fields[4] === ''
        ? []
        : fields[4].split(',').map((value) => value.trim()),
    note: fields[5] ?? '',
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
if (samples.length !== 250 || goldRows.length !== 250) {
  throw new Error(
    `expected 250 samples and gold rows, got ${samples.length} and ${goldRows.length}`,
  );
}
for (const sample of samples) {
  const gold = goldById.get(sample.ad_id)!;
  if (gold.stratum !== sample.stratum) {
    throw new Error(`stratum mismatch for ${sample.ad_id}`);
  }
  if (!(gold.stratum in FAMILY_LABELS)) {
    throw new Error(`unknown stratum: ${gold.stratum}`);
  }
}

const labelToFamily = new Map<string, string>();
for (const [family, labels] of Object.entries(FAMILY_LABELS)) {
  for (const label of labels) {
    labelToFamily.set(label, family);
  }
}
const predictions = new Map<string, Predicted>();
function addPrediction(adId: string, label: string, status: string): void {
  const family = labelToFamily.get(label);
  if (family === undefined) {
    return;
  }
  const key = `${adId}:${family}`;
  const predicateStatus = status as Predicted['status'];
  const current = predictions.get(key);
  if (current === undefined) {
    predictions.set(key, { status: predicateStatus, labels: [label] });
  } else {
    if (STATUS_RANK[predicateStatus] > STATUS_RANK[current.status]) {
      current.status = predicateStatus;
    }
    current.labels.push(label);
  }
}

const predictionsPath = process.env.SKILLS_PREDICTIONS;
if (predictionsPath !== undefined) {
  const rows: Array<{
    ad_id: string;
    label: string;
    status: string;
  }> = JSON.parse(await readFile(predictionsPath, 'utf8'));
  for (const row of rows) {
    addPrediction(row.ad_id, row.label, row.status);
  }
} else {
  const db = await openDb({
    path: dbPath(),
    readOnly: true,
  });
  try {
    const ids = samples.map((sample) => `'${sample.ad_id}'`).join(', ');
    const reader = await db.connection.runAndReadAll(`
      SELECT s.ad_id, c.preferred_label, s.status
      FROM ad_skills s
      JOIN skill_concepts c ON c.concept_id = s.skill_id
      WHERE s.ad_id IN (${ids})
    `);
    for (const row of reader.getRows()) {
      addPrediction(String(row[0]), String(row[1]), String(row[2]));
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

interface FamilyScore extends BinaryScore {
  n: number;
  statusExact: number;
  statusAccuracy: number;
}

function scoreFamily(rows: GoldRow[]): FamilyScore {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let statusExact = 0;
  for (const gold of rows) {
    const predicted = predictions.get(`${gold.ad_id}:${gold.stratum}`);
    const predictedPresent = predicted !== undefined;
    if (gold.present && predictedPresent) {
      tp += 1;
      if (predicted.status === gold.status) {
        statusExact += 1;
      }
    } else if (gold.present) {
      fn += 1;
    } else if (predictedPresent) {
      fp += 1;
    } else {
      tn += 1;
    }
  }
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  return {
    n: rows.length,
    gold: tp + fn,
    predicted: tp + fp,
    tp,
    fp,
    fn,
    tn,
    precision: round(precision),
    recall: round(recall),
    f1: round(ratio(2 * precision * recall, precision + recall)),
    statusExact,
    statusAccuracy: round(ratio(statusExact, tp)),
  };
}

const familyNames = ['java', 'python', 'c_family', 'frontend', 'ambiguous', 'docker'];
const byFamily: Record<string, FamilyScore> = {};
for (const family of familyNames) {
  byFamily[family] = scoreFamily(
    goldRows.filter((row) => row.stratum === family),
  );
}

const namedRows = goldRows.filter(
  (row) => row.stratum !== 'ambiguous' && row.stratum !== 'docker',
);
const named = scoreFamily(namedRows);
const ambiguous = byFamily.ambiguous;

const errors = goldRows.flatMap((gold) => {
  const predicted = predictions.get(`${gold.ad_id}:${gold.stratum}`);
  const predictedPresent = predicted !== undefined;
  if (gold.present !== predictedPresent) {
    return [
      {
        ad_id: gold.ad_id,
        stratum: gold.stratum,
        field: 'presence',
        gold: gold.present ? gold.status : 'absent',
        predicted: predicted?.status ?? 'absent',
        labels: predicted?.labels ?? [],
        note: gold.note,
      },
    ];
  }
  if (gold.present && predictedPresent && predicted.status !== gold.status) {
    return [
      {
        ad_id: gold.ad_id,
        stratum: gold.stratum,
        field: 'status',
        gold: gold.status,
        predicted: predicted.status,
        labels: predicted.labels,
        note: gold.note,
      },
    ];
  }
  return [];
});

const gates = [
  {
    name: 'named-skill precision >= 0.90',
    value: named.precision,
    pass: named.precision >= 0.9,
  },
  {
    name: 'named-skill recall >= 0.70',
    value: named.recall,
    pass: named.recall >= 0.7,
  },
  {
    name: 'ambiguous-skill precision >= 0.80',
    value: ambiguous.precision,
    pass: ambiguous.precision >= 0.8,
  },
];

const metrics = {
  sample: {
    ads: goldRows.length,
    byStratum: Object.fromEntries(
      familyNames.map((family) => [family, byFamily[family].n]),
    ),
  },
  named,
  ambiguous,
  byFamily,
  gates,
};

await writeFile(
  path.join(OUTPUT_DIR, 'skills-metrics.json'),
  JSON.stringify(metrics, null, 2) + '\n',
);
await writeFile(
  path.join(OUTPUT_DIR, 'skills-errors.json'),
  JSON.stringify(errors, null, 2) + '\n',
);

console.log(JSON.stringify(metrics, null, 2));
const failed = gates.filter((gate) => !gate.pass);
if (failed.length > 0) {
  console.error(`failed gates: ${failed.map((gate) => gate.name).join(', ')}`);
  process.exitCode = 1;
}
