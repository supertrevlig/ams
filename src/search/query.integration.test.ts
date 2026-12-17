import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../db.ts';
import { EMBEDDING_MODEL } from '../embedding.ts';
import { assertSearchSchema, resolveSkills, searchAds, searchHint, type SearchParams } from './query.ts';

test('searches through the published views created by all migrations', async () => {
  const db = await openDb({ path: ':memory:' });
  try {
    const migrations = await db.connection.runAndReadAll('SELECT max(version) FROM schema_migrations');
    assert.equal(Number(migrations.getRows()[0][0]), 12);

    await db.connection.run(`
      INSERT INTO ingest_ads
        (id, headline, employer_name, url, date_posted, application_deadline,
         first_seen, workplace_addresses, brief_description, is_valid,
         canonical_hash, first_seen_snapshot, last_seen_snapshot)
      VALUES
        ('developer', 'Developer', 'Example AB', 'https://example.test/developer',
         DATE '2026-12-01', TIMESTAMP '2099-01-01 00:00:00',
         TIMESTAMP '2026-12-01 00:00:00',
         [{'municipality':'Stockholm','region':'Stockholms län','country':'Sverige'}],
         'Synthetic developer ad', true, 'h1', DATE '2026-12-01', DATE '2026-12-01'),
        ('duplicate', 'Developer', 'Example AB', 'https://example.test/duplicate',
         DATE '2026-12-02', TIMESTAMP '2099-01-01 00:00:00',
         TIMESTAMP '2026-12-02 00:00:00',
         [{'municipality':'Stockholm','region':'Stockholms län','country':'Sverige'}],
         'Synthetic duplicate ad', true, 'h2', DATE '2026-12-02', DATE '2026-12-02'),
        ('nurse', 'Nurse', 'Other AB', 'https://example.test/nurse',
         DATE '2026-12-03', TIMESTAMP '2099-01-01 00:00:00',
         TIMESTAMP '2026-12-03 00:00:00',
         [{'municipality':'Göteborg','region':'Västra Götalands län','country':'Sverige'}],
         'Synthetic nurse ad', true, 'h3', DATE '2026-12-03', DATE '2026-12-03'),
        ('expired', 'Expired ad', 'Expired AB', 'https://example.test/expired',
         DATE '2026-12-04', TIMESTAMP '2000-01-01 00:00:00',
         TIMESTAMP '2026-12-04 00:00:00',
         [{'municipality':'Stockholm','region':'Stockholms län','country':'Sverige'}],
         'Synthetic expired ad', true, 'h4', DATE '2026-12-04', DATE '2026-12-04');

      INSERT INTO occupations_concepts (concept_id, preferred_label, deprecated, ssyk_lvl4)
      VALUES ('developer-concept', 'Systemutvecklare', false, '2512'),
             ('nurse-concept', 'Sjuksköterska', false, '2221');

      INSERT INTO occupations_assignments
        (ad_id, concept_id, method, confidence, flags, source_hash, assigned_at)
      VALUES ('developer', 'developer-concept', 'source', 1, [], 'h1', current_timestamp),
             ('nurse', 'nurse-concept', 'source', 1, [], 'h3', current_timestamp);

      INSERT INTO occupations_embeddings
        (ad_id, model, text_hash, source_hash, vector, created_at)
      VALUES ('developer', '${EMBEDDING_MODEL}', 't1', 'h1', [1.0, 0.0], current_timestamp),
             ('duplicate', '${EMBEDDING_MODEL}', 't2', 'h2', [0.8, 0.2], current_timestamp),
             ('nurse', '${EMBEDDING_MODEL}', 't3', 'h3', [0.0, 1.0], current_timestamp),
             ('expired', '${EMBEDDING_MODEL}', 't4', 'h4', [1.0, 0.0], current_timestamp);

      INSERT INTO occupations_concept_embeddings (concept_id, model, vector, created_at)
      VALUES ('developer-concept', '${EMBEDDING_MODEL}', [1.0, 0.0], current_timestamp),
             ('nurse-concept', '${EMBEDDING_MODEL}', [0.0, 1.0], current_timestamp);

      INSERT INTO fulltext_targets
        (ad_id, doc_key, kind, target_url, source_canonical_hash, resolved_at)
      VALUES ('developer', 'pb:1', 'platsbanken', 'https://api.test/ad/1', 'h1', current_timestamp);
      INSERT INTO fulltext_documents
        (doc_key, kind, source_url, status, fetched_at, application_url, text)
      VALUES ('pb:1', 'platsbanken', 'https://api.test/ad/1', 'ok', current_timestamp,
              'https://apply.test/developer', 'Synthetic full text');

      INSERT INTO requirements_skill_concepts
        (concept_id, preferred_label, deprecated)
      VALUES ('java', 'Java, programmeringsspråk', false);
      INSERT INTO requirements_skill_terms (concept_id, term, kind, normalized)
      VALUES ('java', 'Java', 'alternative', 'java');
      INSERT INTO requirements_skills
        (ad_id, skill_id, status, confidence, source, source_hash, extractor_version, extracted_at)
      VALUES ('developer', 'java', 'required', 0.9, 'lexicon', 'h1', 'skills-4', current_timestamp);
      INSERT INTO requirements_extractions
        (ad_id, source_hash, extractor_version, requirements_stated, entry_level,
         entry_level_confidence, experience_required, flags, method, extracted_at)
      VALUES ('developer', 'h1', 'requirements-5', true, true, 0.9, false,
              [], 'rule', current_timestamp);
    `);

    await assertSearchSchema(db.connection);
    const skills = await resolveSkills(db.connection, ['Java']);
    assert.deepEqual(skills.map((skill) => skill.concept_id), ['java']);

    const params: SearchParams = {
      vector: [1, 0],
      location: { kind: 'municipality', name: 'Stockholm', region: 'Stockholms län' },
      includeExpired: false,
      includeUnknownLocation: false,
      dedupe: true,
      minScore: null,
      skillIds: ['java'],
      entryLevel: true,
      maxExperience: 0,
      includeUnknownRequirements: false,
      limit: 10,
      offset: 0,
    };
    const result = await searchAds(db.connection, params);
    assert.equal(result.candidates, 1);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].ad_id, 'developer');
    assert.equal(result.results[0].application_url, 'https://apply.test/developer');
    assert.equal(result.results[0].fulltext, 'Synthetic full text');
    assert.deepEqual(result.results[0].occupation, {
      concept_id: 'developer-concept', name: 'Systemutvecklare', ssyk_lvl4: '2512',
    });
    assert.deepEqual(result.results[0].requirements, {
      required: ['Java, programmeringsspråk'],
      preferred: [],
      optional: [],
    });
    assert.ok(result.results[0].score !== null && result.results[0].score > 0.99);

    const raw = await searchAds(db.connection, {
      ...params, dedupe: false, skillIds: [], entryLevel: false, maxExperience: null,
    });
    assert.deepEqual(raw.results.map((ad) => ad.ad_id), ['developer', 'duplicate']);
    const hint = await searchHint(db.connection, [1, 0]);
    assert.equal(hint?.concept_id, 'developer-concept');
  } finally {
    db.close();
  }
});
