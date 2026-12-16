import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSkillIndex,
  extractSkills,
  type SkillIndex,
} from './skills.ts';
import {
  normalizeSkillTerm,
  skillCatalogHash,
  type SkillCatalog,
  type SkillConceptRow,
  type SkillTermRow,
} from './taxonomy.ts';

function concept(
  id: string,
  label: string,
  aliases: string[] = [],
  extra: Partial<SkillConceptRow> = {},
): SkillConceptRow {
  return {
    concept_id: id,
    preferred_label: label,
    definition: label,
    deprecated: false,
    replaced_by: null,
    ...extra,
  };
}

function catalog(
  entries: Array<{
    concept: SkillConceptRow;
    aliases?: string[];
  }>,
): SkillCatalog {
  const concepts: SkillConceptRow[] = [];
  const terms: SkillTermRow[] = [];
  for (const entry of entries) {
    concepts.push(entry.concept);
    terms.push({
      concept_id: entry.concept.concept_id,
      term: entry.concept.preferred_label,
      kind: 'preferred',
      normalized: normalizeSkillTerm(entry.concept.preferred_label),
    });
    for (const alias of entry.aliases ?? []) {
      terms.push({
        concept_id: entry.concept.concept_id,
        term: alias,
        kind: 'alternative',
        normalized: normalizeSkillTerm(alias),
      });
    }
  }
  return {
    concepts,
    terms,
    pages: 1,
    fetchedAt: '2026-12-16T10:00:00Z',
    source: 'test',
    hash: skillCatalogHash(concepts, terms),
  };
}

const index: SkillIndex = buildSkillIndex(
  catalog([
    { concept: concept('java', 'Java, programmeringsspråk'), aliases: ['Java', 'Javautveckling'] },
    { concept: concept('js', 'JavaScript, programmeringsspråk'), aliases: ['JavaScript'] },
    { concept: concept('python', 'Python, programmeringsspråk'), aliases: ['Python'] },
    { concept: concept('c', 'C, programmeringsspråk'), aliases: ['C'] },
    { concept: concept('cpp', 'C++, programmeringsspråk'), aliases: ['C++'] },
    { concept: concept('csharp', 'C#, programmeringsspråk'), aliases: ['Csharp', 'C #'] },
    { concept: concept('go', 'Go, programmeringsspråk'), aliases: ['Go', 'Golang'] },
    { concept: concept('r', 'R, programmeringsspråk'), aliases: ['R'] },
    { concept: concept('scala', 'Scala, programmeringsspråk'), aliases: ['Scala'] },
    { concept: concept('scala-business', 'Scala, affärssystem'), aliases: ['Scala'] },
    { concept: concept('spring', 'Spring, ramverk'), aliases: ['Spring'] },
    { concept: concept('spring-boot', 'Spring Boot, ramverk'), aliases: ['Spring Boot'] },
    { concept: concept('react', 'React, ramverk'), aliases: ['React', 'React.js'] },
    { concept: concept('kubernetes', 'Kubernetes'), aliases: ['Kubernetes', 'K8s'] },
    { concept: concept('docker', 'Docker'), aliases: ['Docker'] },
    { concept: concept('excel', 'Microsoft Excel'), aliases: ['Excel'] },
    { concept: concept('vi', 'Vi, texteditor'), aliases: ['Vi'] },
    { concept: concept('z7wE_9xb_3jX', 'Kollektivavtal') },
    { concept: concept('socionomexamen', 'Socionomexamen') },
    { concept: concept('gymnasieutbildning', 'Gymnasieutbildning') },
    { concept: concept('utbildningsadministration', 'Utbildningsadministration') },
    { concept: concept('iUew_moc_BRk', 'Programmering') },
    { concept: concept('ar', 'Augmented reality/AR'), aliases: ['AR'] },
    { concept: concept('can', 'CAN, kommunikationsprotokoll'), aliases: ['CAN'] },
    {
      concept: concept('access', 'Access, databashanterare'),
      aliases: ['Access', 'Microsoft Access'],
    },
    {
      concept: concept('balans', 'Balans, redovisningssystem'),
      aliases: ['Balans'],
    },
    { concept: concept('deprecated', 'Old Java', ['OldJava'], { deprecated: true }) },
  ]),
);

function extract(text: string, enrichment: unknown = null) {
  return extractSkills(
    {
      headline: null,
      briefDescription: null,
      documentText: text,
      enrichment,
    },
    index,
  );
}

function labels(result: ReturnType<typeof extract>): string[] {
  return result.skills.map((skill) => skill.label);
}

void test('matches Java and Python without matching JavaScript', () => {
  const result = extract('Java och Python');
  assert.deepEqual(labels(result), ['Java, programmeringsspråk', 'Python, programmeringsspråk']);
  assert.ok(result.skills.every((skill) => skill.status === 'mentioned'));
});

void test('does not match Java inside JavaScript', () => {
  const result = extract('JavaScript');
  assert.deepEqual(labels(result), ['JavaScript, programmeringsspråk']);
});

void test('keeps C, C++ and C# distinct', () => {
  const result = extract('Krav: C# och C++');
  assert.deepEqual(labels(result), [
    'C#, programmeringsspråk',
    'C++, programmeringsspråk',
  ]);
  assert.ok(result.skills.every((skill) => skill.status === 'required'));
});

void test('accepts an ambiguous C only with programming context', () => {
  assert.deepEqual(labels(extract('C')), []);
  const result = extract('Java och C');
  assert.ok(labels(result).includes('C, programmeringsspråk'));
});

void test('ignores link artifacts and React as a verb', () => {
  assert.deepEqual(labels(extract('Läs mer javascript:void(0)')), []);
  assert.deepEqual(labels(extract('frontend team, react and identify issues')), []);
});

void test('splits slash and hyphen variants for known skills', () => {
  const result = extract('Krav: c#-utveckling och c/c++');
  assert.ok(labels(result).includes('C#, programmeringsspråk'));
  assert.ok(labels(result).includes('C, programmeringsspråk'));
  assert.ok(labels(result).includes('C++, programmeringsspråk'));
});

void test('marks skills under a qualification heading as required', () => {
  const result = extract('Kvalifikationer: Java');
  assert.equal(result.skills[0]?.status, 'required');
});

void test('uses the alias map when the catalog has only the full label', () => {
  const aliasIndex = buildSkillIndex(
    catalog([
      {
        concept: concept('go', 'Go, programmeringsspråk'),
        aliases: [],
      },
    ]),
  );
  const result = extractSkills(
    {
      headline: null,
      briefDescription: null,
      documentText: 'Krav: Golang',
      enrichment: null,
    },
    aliasIndex,
  );
  assert.deepEqual(
    result.skills.map((skill) => skill.label),
    ['Go, programmeringsspråk'],
  );
});

void test('ignores go-to slogans even with a programming word nearby', () => {
  assert.deepEqual(labels(extract('the go to brand för utvecklare')), []);
});

void test('does not mark a negated requirement as required', () => {
  const result = extract('Java är inte ett krav');
  assert.equal(result.skills[0]?.status, 'mentioned');
});

void test('reads English qualification wording as required', () => {
  const result = extract('Working knowledge of Java');
  assert.equal(result.skills[0]?.status, 'required');
});

void test('handles Go and Golang', () => {
  assert.deepEqual(labels(extract('Go')), []);
  assert.deepEqual(labels(extract('Golang')), ['Go, programmeringsspråk']);
  assert.ok(labels(extract('Go och Java')).includes('Go, programmeringsspråk'));
});

void test('prefers Spring Boot over the ambiguous Spring term', () => {
  const result = extract('Spring Boot');
  assert.deepEqual(labels(result), ['Spring Boot, ramverk']);
  assert.deepEqual(labels(extract('Spring')), []);
  assert.ok(labels(extract('Spring framework och Java')).includes('Spring, ramverk'));
});

void test('handles React, R and Scala ambiguity', () => {
  assert.deepEqual(labels(extract('React')), []);
  assert.deepEqual(labels(extract('React.js')), ['React, ramverk']);
  assert.ok(labels(extract('frontend React')).includes('React, ramverk'));

  assert.deepEqual(labels(extract('R')), []);
  assert.ok(labels(extract('R och Python')).includes('R, programmeringsspråk'));

  const scala = extract('Scala och Java');
  assert.ok(labels(scala).includes('Scala, programmeringsspråk'));
  assert.equal(labels(scala).includes('Scala, affärssystem'), false);
});

void test('derives required, preferred and mentioned status from sections', () => {
  const result = extract(
    'Vi använder Kubernetes.\nKrav:\n- Java\nMeriterande:\n- Python',
  );
  const byLabel = new Map(result.skills.map((skill) => [skill.label, skill.status]));
  assert.equal(byLabel.get('Java, programmeringsspråk'), 'required');
  assert.equal(byLabel.get('Python, programmeringsspråk'), 'preferred');
  assert.equal(byLabel.get('Kubernetes'), 'mentioned');
});

void test('matches aliases and keeps the strongest status', () => {
  const result = extract('Krav: Javautveckling. Vi använder Java.');
  const java = result.skills.filter(
    (skill) => skill.label === 'Java, programmeringsspråk',
  );
  assert.equal(java.length, 1);
  assert.equal(java[0].status, 'required');
});

void test('merges enrichment competencies and skips low predictions', () => {
  const result = extract('Java', {
    enriched_result: {
      enriched_candidates: {
        competencies: [
          { term: 'kubernetes', concept_label: 'Kubernetes', prediction: 0.8 },
          { term: 'docker', concept_label: 'Docker', prediction: 0.3 },
          { term: 'not', concept_label: 'Not', prediction: 0.9 },
          { term: 'java', concept_label: 'Java', prediction: 0.9 },
        ],
      },
    },
  });
  const byLabel = new Map(result.skills.map((skill) => [skill.label, skill]));
  assert.equal(byLabel.get('Java, programmeringsspråk')?.source, 'lexicon');
  assert.equal(byLabel.get('Kubernetes')?.source, 'enrichment');
  assert.equal(byLabel.get('Kubernetes')?.status, 'mentioned');
  assert.equal(byLabel.has('Docker'), false);
  assert.equal(byLabel.has('Not'), false);
  assert.ok(result.flags.includes('enrichment_used'));
});

void test('blocks common-word aliases but keeps full labels', () => {
  assert.equal(index.byTerm.has('vi'), false);
  assert.equal(index.byTerm.has('ar'), false);
  assert.equal(index.byTerm.has('can'), false);

  assert.deepEqual(labels(extract('Vi söker en utvecklare')), []);
  assert.deepEqual(labels(extract('Vi, texteditor')), ['Vi, texteditor']);

  assert.deepEqual(labels(extract('AR')), []);
  assert.deepEqual(labels(extract('Augmented reality/AR')), [
    'Augmented reality/AR',
  ]);

  assert.deepEqual(labels(extract('CAN')), []);
  assert.deepEqual(labels(extract('CAN, kommunikationsprotokoll')), [
    'CAN, kommunikationsprotokoll',
  ]);

  assert.deepEqual(labels(extract('Access')), []);
  assert.deepEqual(labels(extract('Microsoft Access')), [
    'Access, databashanterare',
  ]);

  assert.deepEqual(labels(extract('Balans')), []);
  assert.deepEqual(labels(extract('Balans, redovisningssystem')), [
    'Balans, redovisningssystem',
  ]);
});

void test('blocks credentials, employment terms and work contexts', () => {
  assert.equal(index.byTerm.has('kollektivavtal'), false);
  assert.equal(index.byTerm.has('socionomexamen'), false);
  assert.equal(index.byTerm.has('gymnasieutbildning'), false);
  assert.deepEqual(labels(extract('Kollektivavtal Socionomexamen Gymnasieutbildning')), []);

  const administration = extract('Krav: Utbildningsadministration');
  assert.ok(labels(administration).includes('Utbildningsadministration'));

  const programming = extract('Krav: Programmering');
  assert.equal(
    programming.skills.find((skill) => skill.label === 'Programmering')?.status,
    'mentioned',
  );
});

void test('excludes deprecated skill concepts', () => {
  assert.equal(index.byTerm.has('oldjava'), false);
});

void test('reports no skills for empty text', () => {
  const result = extract('');
  assert.equal(result.skills.length, 0);
  assert.ok(result.flags.includes('no_skills'));
});
