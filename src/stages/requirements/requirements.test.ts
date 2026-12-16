import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REQUIREMENTS_TEXT_CHARS,
  extractRequirements,
} from './requirements.ts';

function extract(text: string, headline: string | null = null) {
  return extractRequirements({
    headline,
    briefDescription: null,
    documentText: text,
  });
}

void test('marks an explicit no-experience ad as entry level', () => {
  const result = extract('Krav:\n- Ingen erfarenhet krävs\n- Vi utbildar dig');
  assert.equal(result.experienceRequired, false);
  assert.equal(result.entryLevel, true);
  assert.equal(result.entryLevelConfidence, 0.9);
  assert.ok(result.flags.includes('explicit_no_experience'));
  assert.ok(result.flags.includes('training_offered'));
});

void test('extracts experience ranges and license codes', () => {
  const result = extract(
    'Krav:\n- Minst 3-5 års erfarenhet av Java\n- Körkort B',
  );
  assert.equal(result.experienceRequired, true);
  assert.equal(result.experienceMinYears, 3);
  assert.equal(result.experienceMaxYears, 5);
  assert.equal(result.licenseRequired, true);
  assert.deepEqual(result.licenseCodes, ['B']);
  assert.equal(result.entryLevel, false);
  assert.equal(result.requiredItems.length, 2);
});

void test('separates preferred experience from required education', () => {
  const result = extract(
    'Meriterande:\n- Erfarenhet av Python\nKrav:\n- Gymnasieutbildning',
  );
  assert.equal(result.experienceRequired, false);
  assert.equal(result.educationRequired, true);
  assert.equal(result.educationLevel, 'secondary');
  assert.equal(result.preferredItems[0]?.category, 'experience');
  assert.equal(result.preferredItems[0]?.value, 'erfarenhet av Python');
  assert.equal(result.requiredItems[0]?.value, 'gymnasieutbildning');
  assert.equal(result.entryLevel, false);
});

void test('handles explicit absence of both experience and education', () => {
  const result = extract('Ingen utbildning krävs. Ingen erfarenhet krävs.');
  assert.equal(result.experienceRequired, false);
  assert.equal(result.educationRequired, false);
  assert.equal(result.educationLevel, 'none');
  assert.equal(result.entryLevel, true);
  assert.ok(result.flags.includes('explicit_no_education'));
});

void test('extracts a degree and a required driver license', () => {
  const result = extract('Krav: Kandidatexamen. Körkort B krävs.');
  assert.equal(result.educationLevel, 'degree');
  assert.equal(result.educationRequired, true);
  assert.equal(result.licenseRequired, true);
  assert.equal(result.entryLevel, false);
});

void test('does not turn education duration into experience', () => {
  const result = extract('Krav: 3-årig gymnasieutbildning.');
  assert.equal(result.experienceRequired, null);
  assert.equal(result.educationLevel, 'secondary');
});

void test('extracts language requirements', () => {
  const result = extract('Din profil:\nDu talar flytande svenska och engelska.');
  assert.deepEqual(
    result.languages.map((language) => language.language),
    ['sv', 'en'],
  );
  assert.ok(
    result.languages.every(
      (language) => language.level === 'fluent' && language.required,
    ),
  );
});

void test('does not treat an offered training as an education requirement', () => {
  const result = extract('Vi erbjuder intern utbildning.');
  assert.equal(result.requirementsStated, false);
  assert.equal(result.educationRequired, null);
  assert.ok(result.flags.includes('training_offered'));
  assert.ok(result.flags.includes('no_requirements_stated'));
});

void test('handles English requirements and preferred licenses', () => {
  const result = extract(
    'Requirements: 3+ years of experience. Nice to have: driver license.',
  );
  assert.equal(result.experienceRequired, true);
  assert.equal(result.experienceMinYears, 3);
  assert.equal(result.licenseRequired, false);
  assert.ok(
    result.preferredItems.some((item) => item.category === 'license'),
  );
});

void test('does not treat junior alone as entry level', () => {
  const result = extract('Junior utvecklare');
  assert.equal(result.entryLevel, false);
  assert.equal(result.requirementsStated, false);
  assert.ok(result.flags.includes('junior_signal'));
});

void test('extracts an experience adjective without years', () => {
  const result = extract('Vi söker en erfaren utvecklare.');
  assert.equal(result.experienceRequired, true);
  assert.equal(result.experienceMinYears, null);
  assert.equal(result.requiredItems.some((item) => item.category === 'experience'), false);
  assert.ok(result.flags.includes('context_unclear'));
});

void test('qualifies generic experience from the evidence', () => {
  const swedish = extract('Krav: Erfarenhet av produktanalys krävs.');
  assert.equal(swedish.experienceRequired, true);
  assert.deepEqual(
    swedish.requiredItems
      .filter((item) => item.category === 'experience')
      .map((item) => item.value),
    ['erfarenhet av produktanalys'],
  );

  const english = extract('Requirements: Experience from product analysis required.');
  assert.equal(english.experienceRequired, true);
  assert.deepEqual(
    english.requiredItems
      .filter((item) => item.category === 'experience')
      .map((item) => item.value),
    ['experience from product analysis'],
  );

  const preferred = extract(
    'Meriterande: Erfarenhet av lager är meriterande, men inget krav.',
  );
  assert.equal(preferred.experienceRequired, false);
  assert.deepEqual(
    preferred.preferredItems
      .filter((item) => item.category === 'experience')
      .map((item) => item.value),
    ['erfarenhet av lager'],
  );
});

void test('never stores a bare generic experience item', () => {
  const adjective = extract('Vi söker en erfaren utvecklare.');
  assert.equal(adjective.experienceRequired, true);
  assert.equal(adjective.requirementsStated, true);
  assert.equal(
    [...adjective.requiredItems, ...adjective.preferredItems].some(
      (item) => item.category === 'experience' && item.value === 'erfarenhet',
    ),
    false,
  );

  const bare = extract('Krav: Har erfarenhet.');
  assert.equal(bare.experienceRequired, true);
  assert.equal(
    bare.requiredItems.some(
      (item) => item.category === 'experience' && item.value === 'erfarenhet',
    ),
    false,
  );
});

void test('a required license cancels entry level', () => {
  const result = extract('Ingen erfarenhet krävs men körkort B krävs.');
  assert.equal(result.experienceRequired, false);
  assert.equal(result.licenseRequired, true);
  assert.equal(result.entryLevel, false);
});

void test('flags contradictory explicit absence and requirement', () => {
  const result = extract(
    'Ingen erfarenhet krävs. Minst 3 års erfarenhet krävs.',
  );
  assert.equal(result.experienceRequired, true);
  assert.equal(result.experienceMinYears, 3);
  assert.ok(result.flags.includes('contradiction'));
});

void test('does not turn "no degree" into a degree requirement', () => {
  const result = extract('No degree required.');
  assert.equal(result.educationRequired, false);
  assert.equal(result.educationLevel, 'none');
});

void test('preserves specific credentials as requirement items', () => {
  const result = extract('Krav: Socionomexamen.');
  assert.equal(result.educationRequired, true);
  assert.equal(result.educationLevel, 'degree');
  assert.ok(
    result.requiredItems.some(
      (item) => item.category === 'credential' && item.value === 'socionomexamen',
    ),
  );
  assert.equal(result.entryLevel, false);
});

void test('maps gymnasieexamen to secondary and keeps the credential', () => {
  const result = extract('Krav: Gymnasieexamen eller motsvarande.');
  assert.equal(result.educationLevel, 'secondary');
  assert.equal(result.educationRequired, true);
  assert.ok(
    result.requiredItems.some(
      (item) => item.category === 'credential' && item.value === 'gymnasieexamen',
    ),
  );
});

void test('does not treat education administration as a credential', () => {
  const result = extract('Krav: Utbildningsadministration.');
  assert.equal(result.educationRequired, null);
  assert.equal(
    result.requiredItems.some((item) => item.category === 'credential'),
    false,
  );
});

void test('does not treat an offered vocational training as a credential', () => {
  const result = extract('Vi erbjuder yrkesutbildning.');
  assert.equal(result.requirementsStated, false);
  assert.equal(result.requiredItems.length, 0);
});

void test('handles inga förkunskaper and earlier experience negation', () => {
  const result = extract('Inga förkunskaper krävs. Tidigare erfarenhet är inget krav.');
  assert.equal(result.experienceRequired, false);
  assert.equal(result.entryLevel, true);
  assert.ok(result.flags.includes('explicit_no_experience'));
});

void test('treats meriterande men inget krav as preferred', () => {
  const result = extract(
    'Krav: Körkort B.\nMeriterande: Erfarenhet av lager, meriterande men inget krav.',
  );
  assert.equal(result.experienceRequired, false);
  assert.equal(result.licenseRequired, true);
  assert.equal(result.entryLevel, false);
});

void test('reads a meriterande heading for the following bullets', () => {
  const result = extract(
    'Krav:\n- Gymnasieutbildning\nDet är meriterande om du:\n- Har B-körkort',
  );
  assert.equal(result.licenseRequired, false);
  assert.equal(result.educationRequired, true);
});

void test('does not treat erfaren personal as a candidate requirement', () => {
  const result = extract(
    'Om jobbet: Du kommer att arbeta med erfaren personal som stöd.',
  );
  assert.equal(result.experienceRequired, null);
  assert.equal(result.entryLevel, false);
});

void test('does not read company history as candidate experience', () => {
  const result = extract(
    'Om företaget: Vi är ett bemanningsföretag med över 20 års erfarenhet av att matcha kandidater.',
  );
  assert.equal(result.experienceRequired, null);
});

void test('keeps unnamed education requirements without a level', () => {
  const result = extract('Krav: Utbildning inom park eller trädgård krävs.');
  assert.equal(result.educationRequired, true);
  assert.equal(result.educationLevel, null);
  assert.ok(
    result.requiredItems.some(
      (item) => item.category === 'education' && item.value === 'utbildning',
    ),
  );
});

void test('marks no-education phrasing as entry level', () => {
  const result = extract('Behöver inte vara utbildad instruktör – vi utbildar dig.');
  assert.equal(result.educationRequired, false);
  assert.equal(result.entryLevel, true);
});

void test('lets a language requirement coexist with entry level', () => {
  const result = extract('Ingen erfarenhet krävs. Du talar svenska och engelska.');
  assert.equal(result.entryLevel, true);
  assert.ok(result.languages.some((language) => language.language === 'sv'));
});

void test('reads degree wording without a Swedish applicant cue', () => {
  const result = extract(
    'You are a recent university graduate in economics or a related field.',
  );
  assert.equal(result.educationLevel, 'degree');
  assert.equal(result.educationRequired, true);
});

void test('extracts behörigheterna C och CE as license codes', () => {
  const result = extract(
    'Krav: Godkänd tung trafiklärare för behörigheterna C och CE.',
  );
  assert.equal(result.licenseRequired, true);
  assert.deepEqual(result.licenseCodes, ['C', 'CE']);
});

void test('reads English and vague-year experience requirements', () => {
  const english = extract(
    'Significant experience in learning and development is required.',
  );
  assert.equal(english.experienceRequired, true);
  assert.equal(english.requiredItems[0]?.value, 'experience in learning and development');

  const vague = extract('Krav: Flera års erfarenhet av lager.');
  assert.equal(vague.experienceRequired, true);
  assert.equal(vague.experienceMinYears, null);
  assert.equal(vague.requiredItems[0]?.value, 'erfarenhet av lager');
});

void test('splits sentences on semicolons', () => {
  const result = extract(
    'Du har tidigare erfarenhet av försäljning; telefonförsäljning är meriterande.',
  );
  assert.equal(result.experienceRequired, true);
});

void test('flags truncated text', () => {
  const text = `${'a'.repeat(REQUIREMENTS_TEXT_CHARS)} Ingen erfarenhet krävs`;
  const result = extract(text);
  assert.ok(result.flags.includes('truncated_text'));
});
