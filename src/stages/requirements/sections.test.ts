import assert from 'node:assert/strict';
import test from 'node:test';
import { foldText } from './patterns.ts';
import { segmentText, splitSentences, stripBullet } from './sections.ts';

void test('folds text while keeping range and plus punctuation', () => {
  assert.equal(foldText('Minst 3–5 års erfarenhet'), 'minst 3-5 ars erfarenhet');
  assert.equal(foldText('3 + år'), '3+ar');
  assert.equal(foldText('Högskola/Universitet'), 'hogskola/universitet');
  assert.equal(foldText('Körkort B'), 'korkort b');
});

void test('strips common bullet markers', () => {
  assert.equal(stripBullet('- Minst 3 års erfarenhet'), 'Minst 3 års erfarenhet');
  assert.equal(stripBullet('1. Körkort B'), 'Körkort B');
  assert.equal(stripBullet('## Krav'), 'Krav');
});

void test('splits sentences without splitting decimals', () => {
  assert.deepEqual(splitSentences('Ingen erfarenhet krävs. Vi utbildar dig.'), [
    'Ingen erfarenhet krävs',
    'Vi utbildar dig',
  ]);
  assert.deepEqual(splitSentences('Erfarenhet 3.5 år av Java'), [
    'Erfarenhet 3.5 år av Java',
  ]);
});

void test('assigns section context across headings and bullets', () => {
  const segments = segmentText(
    'Krav:\n- Minst 3 års erfarenhet\nMeriterande: truckkort\n- Körkort B',
  );
  assert.deepEqual(
    segments.map((segment) => [segment.section, segment.text]),
    [
      ['required', 'Minst 3 års erfarenhet'],
      ['preferred', 'truckkort'],
      ['preferred', 'Körkort B'],
    ],
  );
});

void test('handles inline headings and ignores "inga krav"', () => {
  const segments = segmentText('Krav: Körkort B\nInga krav på erfarenhet.');
  assert.equal(segments[0]?.section, 'required');
  assert.equal(segments[0]?.text, 'Körkort B');
  assert.equal(segments[1]?.section, 'required');
});

void test('keeps a neutral section when there is no heading', () => {
  const segments = segmentText('Vi söker en erfaren utvecklare.');
  assert.equal(segments.length, 1);
  assert.equal(segments[0]?.section, 'neutral');
  assert.equal(segments[0]?.heading, null);
});
