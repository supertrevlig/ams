import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApiClient, mapWithConcurrency } from './api.ts';

async function withServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const OK_TEXT = 'Full text '.repeat(21);
const OK_BODY = JSON.stringify({
  headline: 'Test ad',
  removed: false,
  description: { text: OK_TEXT, text_formatted: '<p>Full text</p>' },
  employer: { name: 'Test AB' },
  application_details: { url: 'https://example.com/apply' },
  webpage_url: 'https://arbetsformedlingen.se/platsbanken/annonser/111',
});

test('maps ok, removed, missing and malformed ads', async () => {
  await withServer(
    (request, response) => {
      const url = request.url ?? '';
      if (url === '/ad/111') {
        response.end(OK_BODY);
      } else if (url === '/ad/222') {
        response.end(
          JSON.stringify({
            headline: 'Gone',
            removed: true,
            webpage_url: 'https://arbetsformedlingen.se/platsbanken/annonser/222',
          }),
        );
      } else if (url === '/ad/333') {
        response.statusCode = 404;
        response.end('not found');
      } else {
        response.end('not json');
      }
    },
    async (baseUrl) => {
      const client = createApiClient({ baseUrl, backoffMs: 5, timeoutMs: 2_000 });

      const ok = await client.fetchAd('111');
      assert.equal(ok.status, 'ok');
      assert.equal(ok.httpStatus, 200);
      assert.equal(ok.text, OK_TEXT);
      assert.equal(ok.textHtml, '<p>Full text</p>');
      assert.equal(ok.headline, 'Test ad');
      assert.equal(ok.employerName, 'Test AB');
      assert.equal(ok.applicationUrl, 'https://example.com/apply');
      assert.ok(ok.bytes !== null && ok.bytes > 0);
      assert.ok(ok.documentJson !== null);

      const removed = await client.fetchAd('222');
      assert.equal(removed.status, 'removed');
      assert.equal(removed.text, null);
      assert.equal(
        removed.applicationUrl,
        'https://arbetsformedlingen.se/platsbanken/annonser/222',
      );

      const missing = await client.fetchAd('333');
      assert.equal(missing.status, 'removed');
      assert.equal(missing.httpStatus, 404);
      assert.equal(missing.error, 'HTTP 404');

      const malformed = await client.fetchAd('555');
      assert.equal(malformed.status, 'parse_error');
    },
  );
});

test('treats API descriptions below 200 characters as empty', async () => {
  await withServer(
    (request, response) => {
      const short = request.url === '/ad/short';
      const removed = request.url === '/ad/removed';
      response.end(JSON.stringify({
        removed,
        description: {
          text: 'x'.repeat(short ? 199 : removed ? 1 : 200),
          text_formatted: '<p>description</p>',
        },
      }));
    },
    async (baseUrl) => {
      const client = createApiClient({ baseUrl, attempts: 1 });
      const short = await client.fetchAd('short');
      assert.equal(short.status, 'empty');
      assert.equal(short.text, null);
      assert.equal(short.textHtml, null);
      assert.equal(short.error, 'extracted 199 chars');
      assert.ok(short.documentJson !== null);

      const boundary = await client.fetchAd('boundary');
      assert.equal(boundary.status, 'ok');
      assert.equal(boundary.text?.length, 200);
      assert.equal(boundary.textHtml, '<p>description</p>');

      const removed = await client.fetchAd('removed');
      assert.equal(removed.status, 'removed');
      assert.equal(removed.text, null);
    },
  );
});

test('retries 5xx and gives up after the attempt budget', async () => {
  let transientCalls = 0;
  let failingCalls = 0;
  await withServer(
    (request, response) => {
      const url = request.url ?? '';
      if (url === '/ad/444') {
        transientCalls += 1;
        if (transientCalls === 1) {
          response.statusCode = 503;
          response.end('busy');
          return;
        }
        response.end(OK_BODY);
        return;
      }
      failingCalls += 1;
      response.statusCode = 500;
      response.end('boom');
    },
    async (baseUrl) => {
      const client = createApiClient({ baseUrl, attempts: 3, backoffMs: 5, timeoutMs: 2_000 });

      const recovered = await client.fetchAd('444');
      assert.equal(recovered.status, 'ok');
      assert.equal(transientCalls, 2);

      const failed = await client.fetchAd('999');
      assert.equal(failed.status, 'http_error');
      assert.equal(failed.httpStatus, 500);
      assert.equal(failingCalls, 3);
    },
  );
});

test('mapWithConcurrency bounds the number in flight and keeps order', async () => {
  const items = Array.from({ length: 9 }, (_, index) => index);
  let active = 0;
  let peak = 0;
  const results = await mapWithConcurrency(items, 3, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return item * 2;
  });
  assert.deepEqual(
    results,
    items.map((item) => item * 2),
  );
  assert.equal(peak, 3);
});
