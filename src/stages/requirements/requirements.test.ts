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
  assert.ok(result.flags.includes('context_unclear'));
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

void test('flags truncated text', () => {
  const text = `${'a'.repeat(REQUIREMENTS_TEXT_CHARS)} Ingen erfarenhet krävs`;
  const result = extract(text);
  assert.ok(result.flags.includes('truncated_text'));
});
