import assert from 'node:assert/strict';
import test from 'node:test';
import { listUsage, parseListArgs, ListUsageError } from './list.ts';

test('parses list defaults', () => {
  const parsed = parseListArgs([]);
  assert.deepEqual(parsed, {
    help: false,
    options: {
      limit: 10,
      offset: 0,
      sort: 'newest',
      location: null,
      skills: [],
      includeExpired: false,
      dedupe: true,
      json: false,
      urls: false,
    },
  });
});

test('parses list filters, sorting and paging', () => {
  const parsed = parseListArgs([
    '--limit', '20',
    '--offset', '40',
    '--sort', 'oldest',
    '--location', '  Göteborg  ',
    '--skill', 'Java',
    '--skill', 'Python',
    '--include-expired',
    '--no-dedupe',
    '--json',
  ]);
  assert.equal(parsed.help, false);
  if (!parsed.help) {
    assert.deepEqual(parsed.options, {
      limit: 20,
      offset: 40,
      sort: 'oldest',
      location: 'Göteborg',
      skills: ['Java', 'Python'],
      includeExpired: true,
      dedupe: false,
      json: true,
      urls: false,
    });
  }
});

test('parses list help and rejects bad input', () => {
  assert.deepEqual(parseListArgs(['--help']), { help: true });
  assert.ok(listUsage().includes('Usage: ams list'));

  for (const args of [
    ['--limit', '0'],
    ['--offset', '-1'],
    ['--sort', 'date'],
    ['--skill', ''],
    ['--location', '  '],
    ['--json', '--urls'],
    ['unexpected'],
  ]) {
    assert.throws(() => parseListArgs(args), ListUsageError);
  }
});
