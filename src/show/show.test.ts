import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openDb } from '../db.ts';
import { runShow } from './index.ts';

interface Env {
  dir: string;
  dbPath: string;
}

async function makeEnv(): Promise<Env> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-show-'));
  return { dir, dbPath: path.join(dir, 'test.duckdb') };
}

async function seed(env: Env): Promise<void> {
  const db = await openDb({ path: env.dbPath });
  try {
    await db.connection.run(`
      INSERT INTO ingest_ads (
        id, headline, employer_name, employer_url, url, identifier,
        employment_type, date_posted, valid_through, application_deadline,
        published_at, first_seen, detected_language, is_valid, ssyk_lvl4,
        occupation, brief_description, source_links, workplace_addresses,
        text_enrichments_results, canonical_hash, text_hash, resolution_hash,
        first_seen_snapshot, last_seen_snapshot
      ) VALUES (
        'ad-1', 'Systemutvecklare', 'Acme AB', 'https://acme.test',
        'https://ad.test/1', 'id-1', 'Vanlig anställning',
        DATE '2026-12-10', DATE '2027-01-09', TIMESTAMP '2027-01-09 23:59:59',
        TIMESTAMP '2026-12-10 00:00:00', TIMESTAMP '2026-12-10 00:00:00',
        'sv', true, '2512',
        '{"name":"Systemutvecklare","occupationalCategory":{"codeValue":"c1"}}'::JSON,
        'Brief text',
        [{'displayName': 'source', 'link': 'https://source.test/1'}],
        [{'municipality': 'Stockholm', 'region': 'Stockholms län',
          'country': 'Sverige'}],
        '{"enriched_result":{}}'::JSON,
        'h', 't', 'r', DATE '2026-12-10', DATE '2026-12-16'
      );

      INSERT INTO occupations_concepts
        (concept_id, preferred_label, deprecated, ssyk_lvl4)
      VALUES ('concept-1', 'Systemutvecklare', false, '2512');

      INSERT INTO occupations_assignments
        (ad_id, source_concept_id, concept_id, method, confidence, flags,
         source_hash, assigned_at)
      VALUES ('ad-1', 'c1', 'concept-1', 'source', 1.0, [], 'r',
              TIMESTAMP '2026-12-16 01:00:00');

      INSERT INTO fulltext_targets
        (ad_id, doc_key, kind, target_url, source_canonical_hash,
         source_resolution_hash, resolved_at)
      VALUES ('ad-1', 'pb:1', 'platsbanken', 'https://api.test/1', 'h', 'r',
              TIMESTAMP '2026-12-16 00:40:00');

      INSERT INTO fulltext_documents
        (doc_key, kind, source_url, status, fetched_at, text, application_url)
      VALUES ('pb:1', 'platsbanken', 'https://source.test/1', 'ok',
              TIMESTAMP '2026-12-16 00:41:00', 'Full text body',
              'www.apply.test/1');

      INSERT INTO requirements_extractions
        (ad_id, source_hash, extractor_version, requirements_stated,
         entry_level, entry_level_confidence, experience_required,
         experience_min_years, experience_max_years, education_level,
         education_required, license_required, license_codes, languages,
         certifications, required_items, preferred_items, evidence, method,
         confidence, flags, extracted_at)
      VALUES (
        'ad-1', 'r', 'requirements-5', true, true, 0.9, true, 3, NULL,
        'degree', true, true, ['B'],
        '[{"language":"sv","level":"fluent","required":true}]'::JSON,
        ['truckkort'],
        '[{"category":"experience","value":"3 års erfarenhet","evidence":"Minst 3 års erfarenhet","section":"Krav","confidence":0.95}]'::JSON,
        '[]'::JSON,
        '[{"text":"Körkort B krävs","section":"Krav","category":"license","confidence":0.95}]'::JSON,
        'rule', 0.95, ['explicit_no_experience'],
        TIMESTAMP '2026-12-16 01:30:00'
      );

      INSERT INTO requirements_skill_concepts
        (concept_id, preferred_label, definition, deprecated, replaced_by)
      VALUES ('java', 'Java, programmeringsspråk', 'Java', false, NULL);

      INSERT INTO requirements_skills
        (ad_id, skill_id, status, confidence, source, evidence, source_hash,
         extractor_version, extracted_at)
      VALUES (
        'ad-1', 'java', 'required', 0.95, 'lexicon',
        '{"text":"Java","section":"Krav"}'::JSON, 'r', 'skills-4',
        TIMESTAMP '2026-12-16 01:30:00'
      );

      INSERT INTO ingest_ad_events
        (snapshot_date, id, event, hash_before, hash_after)
      VALUES (DATE '2026-12-15', 'deleted-ad', 'deleted', 'h', NULL);
    `);
  } finally {
    db.close();
  }
}

interface Capture {
  out: string[];
  err: string[];
  restore: () => void;
}

function capture(): Capture {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  };
  return {
    out,
    err,
    restore: () => {
      console.log = originalLog;
      console.error = originalError;
    },
  };
}

async function run(
  env: Env,
  argv: string[],
): Promise<{ code: number; out: string; err: string }> {
  const output = capture();
  try {
    const code = await runShow(argv, { dbPath: env.dbPath });
    return { code, out: output.out.join('\n'), err: output.err.join('\n') };
  } finally {
    output.restore();
  }
}

void test('prints metadata, assignment, document and full text', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const result = await run(env, ['ad-1']);
    assert.equal(result.code, 0);
    assert.match(result.out, /id\s+ad-1/);
    assert.match(result.out, /headline\s+Systemutvecklare/);
    assert.match(result.out, /employer\s+Acme AB/);
    assert.match(result.out, /occupation\s+Systemutvecklare · SSYK 2512/);
    assert.match(result.out, /document\s+ok · platsbanken/);
    assert.match(result.out, /apply\s+https:\/\/www\.apply\.test\/1/);
    assert.match(result.out, /ad\s+https:\/\/ad\.test\/1/);
    assert.match(result.out, /Full text body/);
    assert.match(result.out, /source\.test/);
    assert.match(result.out, /requirements/);
    assert.match(result.out, /entry level\s+yes \(0\.90\)/);
    assert.match(result.out, /experience\s+yes · 3 years/);
    assert.match(result.out, /license\s+yes · B, truckkort/);
    assert.match(result.out, /required\s+Java, programmeringsspråk/);
    assert.match(result.out, /Körkort B krävs/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('emits a json record', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const result = await run(env, ['ad-1', '--json']);
    assert.equal(result.code, 0);
    const data = JSON.parse(result.out) as Record<string, unknown>;
    assert.equal(data.found, true);
    const ad = data.ad as Record<string, unknown>;
    assert.equal(ad.id, 'ad-1');
    assert.equal(ad.source_name, 'Systemutvecklare');
    const occupation = data.occupation as Record<string, unknown>;
    assert.equal(occupation.concept_id, 'concept-1');
    assert.equal(occupation.ssyk_lvl4, '2512');
    const document = data.document as Record<string, unknown>;
    assert.equal(document.status, 'ok');
    assert.equal(document.application_url, 'https://www.apply.test/1');
    assert.equal(document.text, 'Full text body');
    const requirements = data.requirements as Record<string, unknown>;
    assert.equal(requirements.entry_level, true);
    assert.equal(
      (requirements.experience as Record<string, unknown>).min_years,
      3,
    );
    assert.deepEqual(requirements.license_codes, undefined);
    const license = requirements.license as Record<string, unknown>;
    assert.deepEqual(license.codes, ['B']);
    const skills = data.skills as Array<Record<string, unknown>>;
    assert.equal(skills[0]?.label, 'Java, programmeringsspråk');
    assert.equal(skills[0]?.status, 'required');
    assert.equal(
      (skills[0]?.evidence as Record<string, unknown>).section,
      'Krav',
    );
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('shows missing requirements and skills explicitly', async () => {
  const env = await makeEnv();
  try {
    await seed(env);
    const db = await openDb({ path: env.dbPath });
    try {
      await db.connection.run(`
        DELETE FROM requirements_extractions WHERE ad_id = 'ad-1';
        DELETE FROM requirements_skills WHERE ad_id = 'ad-1';
      `);
    } finally {
      db.close();
    }
    const result = await run(env, ['ad-1']);
    assert.equal(result.code, 0);
    assert.match(result.out, /requirements\n  not extracted/);
    assert.match(result.out, /skills\n  none/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('reports deleted and unknown ads', async () => {
  const env = await makeEnv();
  try {
    await seed(env);

    const deleted = await run(env, ['deleted-ad']);
    assert.equal(deleted.code, 1);
    assert.match(deleted.err, /deleted from the current snapshot on 2026-12-15/);

    const deletedJson = await run(env, ['deleted-ad', '--json']);
    assert.equal(deletedJson.code, 1);
    const deletedData = JSON.parse(deletedJson.out) as Record<string, unknown>;
    assert.equal(deletedData.found, false);
    const lastEvent = deletedData.last_event as Record<string, unknown>;
    assert.equal(lastEvent.event, 'deleted');
    assert.equal(lastEvent.snapshot, '2026-12-15');

    const missing = await run(env, ['missing']);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /ad not found: missing/);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});

void test('requires exactly one ad id', async () => {
  const env = await makeEnv();
  try {
    const none = await run(env, []);
    assert.equal(none.code, 2);
    const extra = await run(env, ['a', 'b']);
    assert.equal(extra.code, 2);
  } finally {
    await rm(env.dir, { recursive: true, force: true });
  }
});
