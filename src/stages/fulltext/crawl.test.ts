import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  createCrawler,
  decodeEntities,
  extractPage,
  htmlToText,
  isAllowed,
  parseRobots,
  type RobotsStore,
} from './crawl.ts';

const LONG = 'Vi söker en erfaren utvecklare med goda kunskaper i TypeScript. '.repeat(6);

function memoryRobots(): RobotsStore & { size: () => number } {
  const map = new Map<string, string>();
  return {
    async get(host) {
      return map.get(host) ?? null;
    },
    async set(host, body) {
      map.set(host, body);
    },
    size: () => map.size,
  };
}

test('parses robots rules with agent groups and wildcards', () => {
  const rules = parseRobots(
    `
    User-agent: *
    Disallow: /private
    Allow: /private/ok
    Disallow: /*/ansokningar/ny
    Crawl-delay: 2
    `,
    'ams-pipeline/0.1',
  );
  assert.equal(isAllowed(rules, '/jobb/1'), true);
  assert.equal(isAllowed(rules, '/private'), false);
  assert.equal(isAllowed(rules, '/private/ok/1'), true);
  assert.equal(isAllowed(rules, '/lediga-jobb/x/ansokningar/ny'), false);
  assert.equal(rules.crawlDelayMs, 2_000);

  const specific = parseRobots(
    `
    User-agent: otherbot
    Disallow: /

    User-agent: ams-pipeline
    Disallow: /secret

    User-agent: *
    Disallow: /
    `,
    'ams-pipeline/0.1',
  );
  assert.equal(isAllowed(specific, '/jobs/1'), true);
  assert.equal(isAllowed(specific, '/secret'), false);

  const wildcardOnly = parseRobots('User-agent: *\nDisallow: /\n', 'ams-pipeline/0.1');
  assert.equal(isAllowed(wildcardOnly, '/anything'), false);
});

test('extracts JSON-LD, @graph and fallback text', () => {
  const jsonLd = `<html lang="sv"><head><title>Testjobb</title>
    <script type="application/ld+json">${JSON.stringify({
      '@context': 'https://schema.org',
      '@type': 'JobPosting',
      title: 'Testjobb',
      description: `<p>${LONG}</p>`,
      hiringOrganization: { name: 'Test AB' },
      url: 'https://example.com/jobs/1',
    })}</script></head><body><nav>Meny</nav><p>${LONG}</p></body></html>`;
  const page = extractPage(jsonLd);
  assert.ok(page.text.length > 200);
  assert.ok(page.text.includes('erfaren utvecklare'));
  assert.ok(page.textHtml !== null);
  assert.equal(page.headline, 'Testjobb');
  assert.equal(page.employerName, 'Test AB');
  assert.equal(page.applicationUrl, 'https://example.com/jobs/1');
  assert.equal(page.lang, 'sv');

  const graph = `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [{ '@type': 'JobPosting', title: 'Grafjobb', description: `<p>${LONG}</p>` }],
  })}</script>`;
  assert.equal(extractPage(graph).headline, 'Grafjobb');

  const fallback = `<html lang="sv"><head><style>.x{}</style></head>
    <body><nav>Meny navigering</nav><main><h1>Städare</h1><p>${LONG}</p></main>
    <footer>Fot</footer></body></html>`;
  const page2 = extractPage(fallback);
  assert.ok(page2.text.includes('Städare'));
  assert.ok(!page2.text.includes('Meny navigering'));
  assert.equal(page2.textHtml, null);

  // ASP.NET wraps the whole page in one form; it must not be stripped.
  const wrapped = `<html><body><form id="aspnetForm"><main><h1>Jobb</h1>
    <p>${LONG}</p></main></form></body></html>`;
  assert.ok(extractPage(wrapped).text.includes('Jobb'));
});

test('decodes entities and strips tags', () => {
  assert.equal(decodeEntities('A &amp; B &#246; &#xE5;'), 'A & B ö å');
  assert.equal(htmlToText('<p>Hej &amp; välkommen</p><p>Rad två</p>'), 'Hej & välkommen\nRad två');
});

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

test('crawls pages, honors robots and retries failures', async () => {
  let robotsHits = 0;
  let blockedHits = 0;
  let flakyHits = 0;

  const jsonLdPage = `<html lang="sv"><head><title>Testjobb</title>
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'JobPosting',
      title: 'Testjobb',
      description: `<p>${LONG}</p>`,
      hiringOrganization: { name: 'Test AB' },
    })}</script></head><body><p>${LONG}</p></body></html>`;
  const fallbackPage = `<html lang="sv"><body><nav>Meny</nav><main><h1>Städare</h1>
    <p>${LONG}</p></main></body></html>`;

  await withServer(
    (request, response) => {
      const url = request.url ?? '';
      if (url === '/robots.txt') {
        robotsHits += 1;
        response.setHeader('content-type', 'text/plain');
        response.end('User-agent: *\nDisallow: /blocked\n');
        return;
      }
      if (url.startsWith('/blocked')) {
        blockedHits += 1;
        response.end(fallbackPage);
        return;
      }
      if (url === '/jobs/1') {
        response.setHeader('content-type', 'text/html; charset=utf-8');
        response.end(jsonLdPage);
        return;
      }
      if (url === '/jobs/2') {
        response.setHeader('content-type', 'text/html; charset=utf-8');
        response.end(fallbackPage);
        return;
      }
      if (url === '/flaky') {
        flakyHits += 1;
        if (flakyHits === 1) {
          response.statusCode = 503;
          response.end('busy');
          return;
        }
        response.setHeader('content-type', 'text/html; charset=utf-8');
        response.end(fallbackPage);
        return;
      }
      response.statusCode = 404;
      response.end('missing');
    },
    async (baseUrl) => {
      const robots = memoryRobots();
      const crawler = createCrawler({
        robots,
        minDelayMs: 1,
        backoffMs: 5,
        timeoutMs: 2_000,
        attempts: 3,
      });

      const first = await crawler.fetchPage(`${baseUrl}/jobs/1`);
      assert.equal(first.status, 'ok');
      assert.ok(first.text !== null && first.text.length > 200);
      assert.equal(first.headline, 'Testjobb');
      assert.equal(first.employerName, 'Test AB');

      const second = await crawler.fetchPage(`${baseUrl}/jobs/2`);
      assert.equal(second.status, 'ok');
      assert.ok(second.text !== null && second.text.includes('Städare'));

      const blocked = await crawler.fetchPage(`${baseUrl}/blocked/x`);
      assert.equal(blocked.status, 'blocked');
      assert.equal(blockedHits, 0);

      const missing = await crawler.fetchPage(`${baseUrl}/missing`);
      assert.equal(missing.status, 'http_error');
      assert.equal(missing.httpStatus, 404);

      const flaky = await crawler.fetchPage(`${baseUrl}/flaky`);
      assert.equal(flaky.status, 'ok');
      assert.equal(flakyHits, 2);

      assert.equal(robotsHits, 1);
      assert.equal(robots.size(), 1);
    },
  );
});

test('treats unavailable robots as blocked', async () => {
  await withServer(
    (_request, response) => {
      response.statusCode = 500;
      response.end('boom');
    },
    async (baseUrl) => {
      const crawler = createCrawler({
        robots: memoryRobots(),
        minDelayMs: 1,
        backoffMs: 5,
        timeoutMs: 2_000,
      });
      const result = await crawler.fetchPage(`${baseUrl}/jobs/1`);
      assert.equal(result.status, 'blocked');
      assert.equal(result.error, 'robots unavailable');
    },
  );
});

test('checks a redirected host robots before requesting its page', async () => {
  let destinationRobotsHits = 0;
  let destinationPageHits = 0;

  await withServer(
    (request, response) => {
      if (request.url === '/robots.txt') {
        destinationRobotsHits++;
        response.end('User-agent: *\nDisallow: /private\n');
      } else {
        destinationPageHits++;
        response.setHeader('content-type', 'text/html');
        response.end(`<html><body>${LONG}</body></html>`);
      }
    },
    async (destination) => {
      await withServer(
        (request, response) => {
          if (request.url === '/robots.txt') {
            response.end('User-agent: *\n');
          } else {
            response.statusCode = 302;
            response.setHeader('location', `${destination}/private/job`);
            response.end();
          }
        },
        async (source) => {
          const crawler = createCrawler({ robots: memoryRobots(), minDelayMs: 1 });
          const result = await crawler.fetchPage(`${source}/redirect`);
          assert.equal(result.status, 'blocked');
          assert.equal(destinationRobotsHits, 1);
          assert.equal(destinationPageHits, 0);
        },
      );
    },
  );
});

test('follows allowed redirects and resolves application links against the final page', async () => {
  await withServer(
    (request, response) => {
      if (request.url === '/robots.txt') {
        response.end('User-agent: *\n');
      } else {
        response.setHeader('content-type', 'text/html');
        response.end(`<script type="application/ld+json">${JSON.stringify({
          '@type': 'JobPosting',
          description: LONG,
          url: '/apply',
        })}</script>`);
      }
    },
    async (destination) => {
      await withServer(
        (request, response) => {
          if (request.url === '/robots.txt') {
            response.end('User-agent: *\n');
          } else {
            response.statusCode = 301;
            response.setHeader('location', `${destination}/jobs/1`);
            response.end();
          }
        },
        async (source) => {
          const crawler = createCrawler({ robots: memoryRobots(), minDelayMs: 1 });
          const result = await crawler.fetchPage(`${source}/redirect`);
          assert.equal(result.status, 'ok');
          assert.equal(result.applicationUrl, `${destination}/apply`);
        },
      );
    },
  );
});
