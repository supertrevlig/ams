import assert from 'node:assert/strict';
import test from 'node:test';
import { displayLinks, normalizeHttpUrl } from './url.ts';

void test('normalizes http(s) and scheme-less values', () => {
  assert.equal(normalizeHttpUrl('https://example.com/job'), 'https://example.com/job');
  assert.equal(normalizeHttpUrl('http://example.com/job'), 'http://example.com/job');
  assert.equal(normalizeHttpUrl('www.example.com/job'), 'https://www.example.com/job');
  assert.equal(normalizeHttpUrl('example.com:8080/job'), 'https://example.com:8080/job');
  assert.equal(normalizeHttpUrl('//example.com/job'), 'https://example.com/job');
  assert.equal(normalizeHttpUrl('  www.example.com  '), 'https://www.example.com/');
});

void test('resolves relative paths against a base', () => {
  assert.equal(normalizeHttpUrl('/apply', 'https://example.com/jobs/1'), 'https://example.com/apply');
  assert.equal(normalizeHttpUrl('./apply', 'https://example.com/jobs/1'), 'https://example.com/jobs/apply');
  assert.equal(normalizeHttpUrl('/apply'), null);
  assert.equal(normalizeHttpUrl('apply', 'https://example.com/jobs/1'), 'https://example.com/jobs/apply');
});

void test('rejects missing and non-web values', () => {
  assert.equal(normalizeHttpUrl(null), null);
  assert.equal(normalizeHttpUrl('   '), null);
  assert.equal(normalizeHttpUrl('mailto:jobs@example.com'), null);
  assert.equal(normalizeHttpUrl('javascript:alert(1)'), null);
  assert.equal(normalizeHttpUrl('ftp://example.com/job'), null);
  assert.equal(normalizeHttpUrl('not a url'), null);
});

void test('shows apply first and the ad page only when different', () => {
  assert.deepEqual(displayLinks('https://arbetsformedlingen.se/1', 'https://example.com/apply'), {
    apply: 'https://example.com/apply',
    ad: 'https://arbetsformedlingen.se/1',
  });
  assert.deepEqual(displayLinks('https://example.com/apply', 'https://example.com/apply'), {
    apply: 'https://example.com/apply',
    ad: null,
  });
  assert.deepEqual(displayLinks('https://example.com/apply', null), {
    apply: null,
    ad: 'https://example.com/apply',
  });
  assert.deepEqual(displayLinks(null, 'https://example.com/apply'), {
    apply: 'https://example.com/apply',
    ad: null,
  });
  assert.deepEqual(displayLinks(null, null), { apply: null, ad: null });
});
