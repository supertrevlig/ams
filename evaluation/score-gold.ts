import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  AMBIGUOUS_MIN,
  HIGH_SIMILARITY,
  LOW_SIMILARITY,
  MARGIN,
  VALIDATE_SIMILARITY,
  type KnnScores,
} from '../src/stages/occupations/validate.ts';

const OUTPUT_DIR = path.join(process.cwd(), 'evaluation');
const METRICS_DIR = process.env.EVAL_OUTPUT_DIR ?? OUTPUT_DIR;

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
  enrichment_concept_id: string | null;
  similarity: number | null;
  knn: Array<{ id: string; score: number }>;
}

interface GoldLabel {
  ad_id: string;
  gold_concept_id: string;
  confidence: number;
  note: string;
}

interface Config {
  low: number;
  high: number;
  validate: number;
  margin: number;
}

interface StrandMetrics {
  n: number;
  source: number;
  enrichment: number;
  knn: number;
  before: number;
  policy: number;
}

const samples: SampleRow[] = JSON.parse(
  await readFile(path.join(OUTPUT_DIR, 'occupations-sample.json'), 'utf8'),
);
const goldText = await readFile(
  path.join(OUTPUT_DIR, 'occupations-gold.tsv'),
  'utf8',
);
const labels: GoldLabel[] = goldText
  .trim()
  .split('\n')
  .slice(1)
  .map((line) => {
    const [ad_id, , gold_concept_id, confidence, note] = line.split('\t');
    return {
      ad_id,
      gold_concept_id,
      confidence: Number(confidence),
      note: note ?? '',
    };
  });
const goldById = new Map<string, GoldLabel>();
for (const label of labels) {
  if (goldById.has(label.ad_id)) {
    throw new Error(`duplicate gold label for ${label.ad_id}`);
  }
  goldById.set(label.ad_id, label);
}
const missing = samples.filter((sample) => !goldById.has(sample.ad_id));
if (missing.length > 0) {
  throw new Error(`missing gold labels for ${missing.length} ads: ${missing[0].ad_id}`);
}
if (samples.length !== 300 || goldById.size !== 300) {
  throw new Error(`expected 300 samples and labels, got ${samples.length} and ${goldById.size}`);
}

const CALIBRATED: Config = {
  low: LOW_SIMILARITY,
  high: HIGH_SIMILARITY,
  validate: VALIDATE_SIMILARITY,
  margin: MARGIN,
};

function goldOf(row: SampleRow): string {
  return goldById.get(row.ad_id)?.gold_concept_id ?? 'unresolved';
}

function scorable(row: SampleRow): boolean {
  const gold = goldOf(row);
  return gold !== 'none' && gold !== 'unresolved';
}

function sourceOf(row: SampleRow): string | null {
  return row.method === 'source' || row.method === 'source_remapped'
    ? row.concept_id
    : null;
}

function enrichmentOf(row: SampleRow): string | null {
  return row.enrichment_concept_id;
}

function knnOf(row: SampleRow): KnnScores | null {
  const [first, second] = row.knn;
  if (first === undefined) {
    return null;
  }
  return {
    top1: first.id,
    top2: second?.id ?? null,
    score1: first.score,
    score2: second?.score ?? null,
  };
}

function marginOf(knn: KnnScores | null): number {
  if (knn === null) {
    return 0;
  }
  return knn.score2 === null ? 1 : knn.score1 - knn.score2;
}

function simulate(row: SampleRow, config: Config): string | null {
  const knn = knnOf(row);
  if (row.method === 'unresolved') {
    return knn !== null && knn.score1 >= config.high && marginOf(knn) >= config.margin
      ? knn.top1
      : null;
  }
  if (row.method === 'label' && row.flags.includes('label_ambiguous')) {
    return knn !== null && knn.score1 >= AMBIGUOUS_MIN ? knn.top1 : null;
  }
  if (row.method === 'label') {
    if (knn === null) {
      return row.concept_id;
    }
    const override =
      knn.top1 !== row.concept_id &&
      knn.score1 >= config.high &&
      marginOf(knn) >= config.margin &&
      (row.similarity === null || row.similarity < config.low);
    return override ? knn.top1 : row.concept_id;
  }
  return row.concept_id;
}

function reviewWorthy(row: SampleRow, config: Config): boolean {
  const knn = knnOf(row);
  if (row.method === 'label' && row.flags.includes('label_ambiguous')) {
    return true;
  }
  if (row.method === 'unresolved') {
    return !(knn !== null && knn.score1 >= config.high && marginOf(knn) >= config.margin);
  }
  if (row.method === 'label') {
    const validated =
      knn !== null &&
      knn.top1 === row.concept_id &&
      knn.score1 >= config.validate &&
      marginOf(knn) >= config.margin;
    const override =
      knn !== null &&
      knn.top1 !== row.concept_id &&
      knn.score1 >= config.high &&
      marginOf(knn) >= config.margin &&
      (row.similarity === null || row.similarity < config.low);
    return !validated && !override;
  }
  if (row.flags.includes('embedding_ambiguous')) {
    return true;
  }
  return row.similarity !== null && row.similarity < config.low;
}

function emptyMetrics(): StrandMetrics {
  return { n: 0, source: 0, enrichment: 0, knn: 0, before: 0, policy: 0 };
}

const byStratum = new Map<string, StrandMetrics>();
const overall = emptyMetrics();
for (const row of samples) {
  if (!scorable(row)) {
    continue;
  }
  const gold = goldOf(row);
  const values = {
    source: sourceOf(row) === gold ? 1 : 0,
    enrichment: enrichmentOf(row) === gold ? 1 : 0,
    knn: knnOf(row)?.top1 === gold ? 1 : 0,
    before: row.concept_id === gold ? 1 : 0,
    policy: simulate(row, CALIBRATED) === gold ? 1 : 0,
  };
  const stratum = byStratum.get(row.stratum) ?? emptyMetrics();
  stratum.n += 1;
  overall.n += 1;
  for (const key of ['source', 'enrichment', 'knn', 'before', 'policy'] as const) {
    stratum[key] += values[key];
    overall[key] += values[key];
  }
  byStratum.set(row.stratum, stratum);
}

function rates(metrics: StrandMetrics): Record<string, number | string> {
  return {
    n: metrics.n,
    source: Number((metrics.source / metrics.n).toFixed(3)),
    enrichment: Number((metrics.enrichment / metrics.n).toFixed(3)),
    knn: Number((metrics.knn / metrics.n).toFixed(3)),
    before: Number((metrics.before / metrics.n).toFixed(3)),
    policy: Number((metrics.policy / metrics.n).toFixed(3)),
  };
}

console.log('overall:', rates(overall));
console.log('by stratum:');
for (const [name, metrics] of byStratum) {
  console.log(' ', name, rates(metrics));
}

const configs: Array<Config & { accuracy: number; review: number }> = [];
for (const low of [0.35, 0.4, 0.45, 0.5]) {
  for (const high of [0.55, 0.6, 0.65, 0.7]) {
    for (const validate of [0.55, 0.6, 0.62, 0.65, 0.7]) {
      for (const margin of [0.02, 0.03, 0.04, 0.05, 0.06]) {
        const config = { low, high, validate, margin };
        let correct = 0;
        let count = 0;
        let review = 0;
        for (const row of samples) {
          if (scorable(row)) {
            count += 1;
            if (simulate(row, config) === goldOf(row)) {
              correct += 1;
            }
          }
          if (reviewWorthy(row, config)) {
            review += 1;
          }
        }
        configs.push({
          ...config,
          accuracy: count === 0 ? 0 : correct / count,
          review: review / samples.length,
        });
      }
    }
  }
}
configs.sort((left, right) => {
  if (right.accuracy !== left.accuracy) {
    return right.accuracy - left.accuracy;
  }
  return left.review - right.review;
});
console.log('top configs:');
for (const config of configs.slice(0, 6)) {
  console.log({
    low: config.low,
    high: config.high,
    validate: config.validate,
    margin: config.margin,
    accuracy: Number(config.accuracy.toFixed(3)),
    review: Number(config.review.toFixed(3)),
  });
}
for (const limit of [0.2, 0.3, 0.4]) {
  const constrained = configs.filter((config) => config.review <= limit);
  const best = constrained.sort((left, right) => right.accuracy - left.accuracy)[0];
  console.log(`best with review <= ${limit}:`, best === undefined ? 'none' : {
    low: best.low,
    high: best.high,
    validate: best.validate,
    margin: best.margin,
    accuracy: Number(best.accuracy.toFixed(3)),
    review: Number(best.review.toFixed(3)),
  });
}
const calibrated = configs.find(
  (config) =>
    config.low === CALIBRATED.low &&
    config.high === CALIBRATED.high &&
    config.validate === CALIBRATED.validate &&
    config.margin === CALIBRATED.margin,
);
console.log('calibrated config:', calibrated === undefined ? 'not in grid' : {
  ...calibrated,
  accuracy: Number(calibrated.accuracy.toFixed(3)),
  review: Number(calibrated.review.toFixed(3)),
});

await writeFile(
  path.join(METRICS_DIR, 'occupations-metrics.json'),
  JSON.stringify(
    {
      sample: {
        ads: samples.length,
        scorable: overall.n,
        noneOrUnresolved: samples.length - overall.n,
      },
      calibrated: CALIBRATED,
      overall: rates(overall),
      byStratum: Object.fromEntries(
        [...byStratum.entries()].map(([name, metrics]) => [name, rates(metrics)]),
      ),
      topConfigs: configs.slice(0, 20).map((config) => ({
        ...config,
        accuracy: Number(config.accuracy.toFixed(4)),
        review: Number(config.review.toFixed(4)),
      })),
    },
    null,
    2,
  ),
);
console.log('wrote evaluation/occupations-gold.tsv and evaluation/occupations-metrics.json');
