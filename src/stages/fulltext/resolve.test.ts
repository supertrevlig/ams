import assert from 'node:assert/strict';
import test from 'node:test';
import { openDb } from '../../db.ts';
import {
  canonicalUrl,
  platsbankenId,
  resolveAd,
  toSourceLinks,
  urlDocKey,
  type SourceLink,
} from './resolve.ts';

function links(...pairs: Array<[string, string]>): SourceLink[] {
  return pairs.map(([displayName, link]) => ({ displayName, link }));
}

test('resolves a Platsbanken url directly', () => {
  const url = 'https://arbetsformedlingen.se/platsbanken/annonser/31822842';
  assert.deepEqual(resolveAd({ id: 'ad-1', url, sourceLinks: [] }), {
    kind: 'platsbanken',
    docKey: 'pb:31822842',
    platsbankenId: '31822842',
    origin: 'url',
    originUrl: url,
  });
});

test('resolves an external ad through its Platsbanken mirror', () => {
  const mirror =
    'https://arbetsformedlingen.se/platsbanken/annonser/31773257?utm_source=joblinks';
  const result = resolveAd({
    id: 'ad-2',
    url: 'https://thehub.io/jobs/6ad2bafce5859d9e98e7243f',
    sourceLinks: links(
      ['thehub.io', 'https://thehub.io/jobs/6ad2bafce5859d9e98e7243f'],
      ['arbetsformedlingen.se', mirror],
    ),
  });
  assert.deepEqual(result, {
    kind: 'platsbanken',
    docKey: 'pb:31773257',
    platsbankenId: '31773257',
    origin: 'source_link',
    originUrl: mirror,
  });
});

test('prefers the ad url over a mirror', () => {
  const result = resolveAd({
    id: 'ad-3',
    url: 'https://arbetsformedlingen.se/platsbanken/annonser/1',
    sourceLinks: links(['arbetsformedlingen.se', 'https://arbetsformedlingen.se/platsbanken/annonser/2']),
  });
  assert.equal(result.kind, 'platsbanken');
  assert.equal(result.kind === 'platsbanken' && result.platsbankenId, '1');
});

test('falls back to crawling the ad url and keeps alternates', () => {
  const result = resolveAd({
    id: 'ad-4',
    url: 'https://www.studentjob.se/lediga-jobb/9636623-phd?utm_source=joblinks',
    sourceLinks: links(
      ['studentjob.se', 'https://www.studentjob.se/lediga-jobb/9636623-phd?utm_source=joblinks'],
      ['ledigajobb.se', 'https://ledigajobb.se/jobb/abc?ps=ams'],
      ['offentligajobb.se', 'https://www.offentligajobb.se/jobad/abc/'],
    ),
  });
  assert.equal(result.kind, 'external');
  if (result.kind !== 'external') {
    return;
  }
  assert.equal(result.targetUrl, 'https://www.studentjob.se/lediga-jobb/9636623-phd');
  assert.equal(result.docKey, urlDocKey(result.targetUrl));
  assert.deepEqual(result.candidates, [
    'https://www.studentjob.se/lediga-jobb/9636623-phd',
    'https://ledigajobb.se/jobb/abc',
    'https://www.offentligajobb.se/jobad/abc',
  ]);
});

test('uses an alternate link when the ad url is client-rendered', () => {
  const result = resolveAd({
    id: 'ad-5',
    url: 'https://www.saljpoolen.se/ad/26773766',
    sourceLinks: links(['ingenjorsjobb.se', 'https://ingenjorsjobb.se/jobs/823414031']),
  });
  assert.equal(result.kind, 'external');
  assert.equal(result.kind === 'external' && result.targetUrl, 'https://ingenjorsjobb.se/jobs/823414031');
});

test('reports ads with no crawlable url as unsupported', () => {
  assert.deepEqual(
    resolveAd({ id: 'ad-6', url: 'https://www.saljpoolen.se/ad/26773766', sourceLinks: [] }),
    { kind: 'unsupported', reason: 'js_only' },
  );
  assert.deepEqual(
    resolveAd({ id: 'ad-7', url: '', sourceLinks: null }),
    { kind: 'unsupported', reason: 'no_http_url' },
  );
});

test('does not treat lookalike hosts as Platsbanken', () => {
  assert.equal(
    platsbankenId('https://evil-arbetsformedlingen.se/platsbanken/annonser/1'),
    null,
  );
  assert.equal(platsbankenId('https://arbetsformedlingen.se/platsbanken/annonser/1/'), '1');
  assert.equal(platsbankenId('https://arbetsformedlingen.se/platsbanken/annonser/abc'), null);
  assert.equal(platsbankenId('https://arbetsformedlingen.se/platsbanken/annonser/1?x=1'), '1');
});

test('canonicalizes external urls', () => {
  assert.equal(
    canonicalUrl('https://Example.COM:443/A/b/?utm_source=x&b=2&a=1#frag'),
    'https://example.com/A/b?a=1&b=2',
  );
  assert.equal(canonicalUrl('http://example.com:80/'), 'http://example.com/');
  assert.equal(canonicalUrl('https://example.com/x/'), 'https://example.com/x');
  assert.equal(
    canonicalUrl('https://example.com/x?ps=ams&ref=1&source=2&keep=3'),
    'https://example.com/x?keep=3',
  );
  assert.equal(canonicalUrl('mailto:jobs@example.com'), null);
  assert.equal(canonicalUrl('not a url'), null);
});

test('reads source links from DuckDB values and JSON', () => {
  assert.deepEqual(
    toSourceLinks({ items: [{ entries: { displayName: 'a', link: 'https://a.example/1' } }] }),
    [{ displayName: 'a', link: 'https://a.example/1' }],
  );
  assert.deepEqual(toSourceLinks('[{"displayName":"b","link":"https://b.example/2"}]'), [
    { displayName: 'b', link: 'https://b.example/2' },
  ]);
  assert.deepEqual(toSourceLinks([{ displayName: 'c', link: 'https://c.example/3' }]), [
    { displayName: 'c', link: 'https://c.example/3' },
  ]);
  assert.deepEqual(toSourceLinks(null), []);
  assert.deepEqual(
    toSourceLinks({ items: [{ entries: { link: 42 } }, { entries: {} }] }),
    [],
  );
});

test('ad_documents lists every ad and joins its document', async () => {
  const db = await openDb({ path: ':memory:' });
  try {
    await db.connection.run(`
      INSERT INTO ingest_ads (id, url, canonical_hash, first_seen_snapshot, last_seen_snapshot)
      VALUES
        ('ad-1', 'https://example.com/1', 'h1', DATE '2026-12-14', DATE '2026-12-14'),
        ('ad-2', 'https://example.com/2', 'h2', DATE '2026-12-14', DATE '2026-12-14')
    `);
    await db.connection.run(`
      INSERT INTO fulltext_targets
        (ad_id, doc_key, kind, target_url, source_canonical_hash, resolved_at)
      VALUES
        ('ad-1', 'pb:111', 'platsbanken', 'https://jobsearch.api.jobtechdev.se/ad/111',
         'h1', TIMESTAMP '2026-12-15 00:00:00')
    `);
    await db.connection.run(`
      INSERT INTO fulltext_documents (doc_key, kind, source_url, status, fetched_at, text)
      VALUES ('pb:111', 'platsbanken', 'https://jobsearch.api.jobtechdev.se/ad/111',
              'ok', TIMESTAMP '2026-12-15 00:00:00', 'Full text one')
    `);

    const reader = await db.connection.runAndReadAll(`
      SELECT ad_id, doc_key, kind, status, text
      FROM ad_documents ORDER BY ad_id
    `);
    assert.deepEqual(reader.getRows(), [
      ['ad-1', 'pb:111', 'platsbanken', 'ok', 'Full text one'],
      ['ad-2', null, 'none', null, null],
    ]);

    const counters = await db.connection.runAndReadAll(`
      SELECT (SELECT count(*) FROM fulltext_fetches),
             (SELECT count(*) FROM fulltext_robots)
    `);
    assert.deepEqual(
      counters.getRows()[0].map((value) => Number(value)),
      [0, 0],
    );
  } finally {
    db.close();
  }
});
