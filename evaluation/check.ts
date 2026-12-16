import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateAssignment } from '../src/stages/occupations/validate.ts';
import type { AssignmentMethod } from '../src/stages/occupations/assign.ts';
import { extractRequirements } from '../src/stages/requirements/requirements.ts';
import { buildSkillIndex, extractSkills } from '../src/stages/requirements/skills.ts';
import { normalizeSkillTerm, skillCatalogHash, type SkillCatalog } from '../src/stages/requirements/taxonomy.ts';
import { dbPath } from '../src/paths.ts';

const EVAL_DIR = import.meta.dirname;
const ROOT = path.dirname(EVAL_DIR);
const exec = promisify(execFile);

interface Fixtures {
  requirements: Array<{
    text: string;
    entryLevel: boolean;
    experienceRequired: boolean | null;
    experienceMinYears?: number;
    licenseRequired: boolean | null;
  }>;
  skills: Array<{ text: string; enrichment?: unknown; expected: string[] }>;
  occupations: Array<{
    method: AssignmentMethod;
    conceptId: string;
    similarity: number;
    top1: string;
    score1: number;
    score2: number;
    expectedConceptId: string;
    expectedMethod: AssignmentMethod;
  }>;
}

function skillCatalog(): SkillCatalog {
  const concepts = [
    { concept_id: 'java', preferred_label: 'Java, programmeringsspråk' },
    { concept_id: 'javascript', preferred_label: 'JavaScript, programmeringsspråk' },
    { concept_id: 'python', preferred_label: 'Python, programmeringsspråk' },
  ].map((entry) => ({ ...entry, definition: null, deprecated: false, replaced_by: null }));
  const terms = concepts.flatMap((concept) => [
    { concept_id: concept.concept_id, term: concept.preferred_label, kind: 'preferred' as const,
      normalized: normalizeSkillTerm(concept.preferred_label) },
    { concept_id: concept.concept_id, term: concept.concept_id === 'javascript' ? 'JavaScript' :
        concept.concept_id === 'java' ? 'Java' : 'Python', kind: 'alternative' as const,
      normalized: normalizeSkillTerm(concept.concept_id) },
  ]);
  return {
    concepts, terms, pages: 1, fetchedAt: '2026-12-16T00:00:00Z', source: 'synthetic',
    hash: skillCatalogHash(concepts, terms),
  };
}

async function checkSynthetic(): Promise<void> {
  const fixtures: Fixtures = JSON.parse(
    await readFile(path.join(EVAL_DIR, 'fixtures', 'check.json'), 'utf8'),
  );
  assert.ok(fixtures.requirements.length > 0 && fixtures.skills.length > 0 && fixtures.occupations.length > 0);
  for (const fixture of fixtures.requirements) {
    const result = extractRequirements({ headline: null, briefDescription: null, documentText: fixture.text });
    assert.equal(result.entryLevel, fixture.entryLevel, fixture.text);
    assert.equal(result.experienceRequired, fixture.experienceRequired, fixture.text);
    assert.equal(result.licenseRequired, fixture.licenseRequired, fixture.text);
    if (fixture.experienceMinYears !== undefined) {
      assert.equal(result.experienceMinYears, fixture.experienceMinYears, fixture.text);
    }
  }
  const index = buildSkillIndex(skillCatalog());
  for (const fixture of fixtures.skills) {
    const result = extractSkills(
      { headline: null, briefDescription: null, documentText: fixture.text,
        enrichment: fixture.enrichment ?? null },
      index,
    );
    assert.deepEqual(
      result.skills.map((skill) => `${skill.skillId}:${skill.status}`).sort(),
      [...fixture.expected].sort(),
      fixture.text,
    );
  }
  for (const fixture of fixtures.occupations) {
    const result = validateAssignment(
      { adId: 'synthetic', sourceConceptId: fixture.method === 'source' ? fixture.conceptId : null,
        conceptId: fixture.conceptId, method: fixture.method, confidence: 0.8, flags: [] },
      fixture.similarity,
      false,
      { top1: fixture.top1, top2: 'other', score1: fixture.score1, score2: fixture.score2 },
    );
    assert.equal(result.assignment.conceptId, fixture.expectedConceptId);
    assert.equal(result.assignment.method, fixture.expectedMethod);
  }
  console.log(`synthetic check passed: ${fixtures.requirements.length} requirements, ${fixtures.skills.length} skills, ${fixtures.occupations.length} occupations`);
}

interface GoldMetrics {
  gates: Array<{ name: string; value: number; pass: boolean }>;
}

async function checkGold(): Promise<void> {
  const database = dbPath();
  await stat(database).catch(() => {
    throw new Error(`gold check requires a local database at ${database}`);
  });
  const output = await mkdtemp('/tmp/opencode/ams-evaluation-');
  try {
    for (const script of ['score-requirements.ts', 'score-skills.ts', 'score-gold.ts']) {
      await exec(process.execPath, [path.join(EVAL_DIR, script)], {
        cwd: ROOT,
        env: { ...process.env, EVAL_OUTPUT_DIR: output },
      });
    }
    for (const name of ['requirements', 'skills']) {
      const metrics: GoldMetrics = JSON.parse(await readFile(path.join(output, `${name}-metrics.json`), 'utf8'));
      assert.ok(metrics.gates.length > 0, `${name}: no scorer gates found`);
      for (const gate of metrics.gates) {
        assert.ok(gate.pass, `${name}: ${gate.name} (actual ${gate.value})`);
      }
      console.log(`${name}: ${metrics.gates.length} published gates passed`);
    }
    const requirements = JSON.parse(await readFile(path.join(output, 'requirements-metrics.json'), 'utf8'));
    const skills = JSON.parse(await readFile(path.join(output, 'skills-metrics.json'), 'utf8'));
    const occupations = JSON.parse(await readFile(path.join(output, 'occupations-metrics.json'), 'utf8'));
    assert.ok(requirements.sample.ads === 300 && skills.sample.ads === 250 && occupations.sample.scorable >= 250,
      'gold sample coverage is incomplete');
    const floors: Array<[string, number, number]> = [
      ['entry-level precision', requirements.overall.entryLevel.precision, 0.90],
      ['entry-level recall', requirements.overall.entryLevel.recall, 0.85],
      ['experience precision', requirements.overall.experienceRequired.precision, 0.88],
      ['experience recall', requirements.overall.experienceRequired.recall, 0.75],
      ['named-skill precision', skills.named.precision, 0.92],
      ['named-skill recall', skills.named.recall, 0.90],
      ['named-skill status accuracy', skills.named.statusAccuracy, 0.65],
      ['occupation policy accuracy', occupations.overall.policy, 0.55],
      ['ambiguous-label accuracy', occupations.byStratum.label_ambiguous.policy, 0.50],
    ];
    for (const [name, value, minimum] of floors) {
      assert.ok(Number.isFinite(value) && value >= minimum, `${name}: ${value} < ${minimum}`);
    }
    console.log(`gold check passed: ${floors.length} regression floors`);
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--gold')) {
  throw new Error('usage: node evaluation/check.ts [--gold]');
}
await checkSynthetic();
if (args[0] === '--gold') {
  await checkGold();
}
