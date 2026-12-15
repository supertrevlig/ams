import assert from 'node:assert/strict';
import test from 'node:test';
import { adEmbeddingText, conceptEmbeddingText, textHash } from './embed.ts';

test('builds ad embedding text with the same null rules as the SQL hash', () => {
  assert.equal(adEmbeddingText('Rubrik', 'brief', 'body'), 'Rubrik\nbody');
  assert.equal(adEmbeddingText('Rubrik', 'brief', null), 'Rubrik\nbrief');
  assert.equal(adEmbeddingText(null, null, null), '\n');
  assert.equal(adEmbeddingText('H', 'brief', ''), 'H\n');

  const long = 'x'.repeat(9_000);
  assert.equal(adEmbeddingText('H', null, long).length, 1 + 1 + 1_500);

  const emoji = '😀'.repeat(2_000);
  const withEmoji = adEmbeddingText('H', null, emoji);
  assert.equal(Array.from(withEmoji).length, 1 + 1 + 1_500);

  assert.equal(textHash('abc'), '900150983cd24fb0d6963f7d28e17f72');
});

test('builds concept text from labels, job titles and definition', () => {
  const text = conceptEmbeddingText({
    preferredLabel: 'Systemutvecklare',
    definition: 'Bygger system.',
    alternatives: ['Programmerare'],
    jobTitles: ['Software Engineer'],
  });
  assert.ok(text.includes('Systemutvecklare'));
  assert.ok(text.includes('Programmerare'));
  assert.ok(text.includes('Software Engineer'));
  assert.ok(text.endsWith('Bygger system.'));
});
