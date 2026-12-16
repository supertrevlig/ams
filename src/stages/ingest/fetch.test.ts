import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fetchSnapshot, headSnapshot } from './fetch.ts';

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

async function absent(file: string): Promise<void> {
  await assert.rejects(access(file), { code: 'ENOENT' });
}

test('downloads to an atomic tarball with the streamed SHA-256', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-fetch-'));
  const body = Buffer.from('synthetic snapshot archive bytes');
  let headCount = 0;
  let getCount = 0;
  try {
    await withServer(
      (request, response) => {
        assert.equal(request.url, '/2026-12-16.tar.gz');
        response.setHeader('content-length', String(body.length));
        if (request.method === 'HEAD') {
          headCount++;
          response.end();
        } else {
          getCount++;
          response.end(body);
        }
      },
      async (baseUrl) => {
        assert.deepEqual(await headSnapshot('2026-12-16', baseUrl), {
          status: 200,
          contentLength: body.length,
        });
        const result = await fetchSnapshot('2026-12-16', dir, baseUrl);
        assert.equal(result.path, path.join(dir, '2026-12-16.tar.gz'));
        assert.equal(result.bytes, body.length);
        assert.equal(result.sha256, createHash('sha256').update(body).digest('hex'));
        assert.deepEqual(await readFile(result.path), body);
        await absent(`${result.path}.part`);
      },
    );
    assert.equal(headCount, 2);
    assert.equal(getCount, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejects HEAD failures and missing lengths without requesting the body', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-fetch-'));
  let getCount = 0;
  try {
    await withServer(
      (request, response) => {
        if (request.method !== 'HEAD') {
          getCount++;
        }
        if (request.url === '/2026-12-16.tar.gz') {
          response.statusCode = 404;
        } else if (request.url === '/2026-12-17.tar.gz') {
          response.statusCode = 503;
        } else if (request.url === '/2026-12-19.tar.gz') {
          response.setHeader('transfer-encoding', 'chunked');
        } else {
          response.setHeader('content-length', '0');
        }
        response.end();
      },
      async (baseUrl) => {
        assert.deepEqual(await headSnapshot('2026-12-16', baseUrl), {
          status: 404, contentLength: null,
        });
        await assert.rejects(fetchSnapshot('2026-12-16', dir, baseUrl), /not published yet/);
        await assert.rejects(fetchSnapshot('2026-12-17', dir, baseUrl), /HEAD .* failed: 503/);
        await assert.rejects(fetchSnapshot('2026-12-18', dir, baseUrl), /no usable content-length/);
        await assert.rejects(fetchSnapshot('2026-12-19', dir, baseUrl), /no usable content-length/);
        assert.equal(getCount, 0);
        await absent(path.join(dir, '2026-12-16.tar.gz.part'));
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET failures and short bodies clean up partial files without replacing an existing tarball', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-fetch-'));
  const existing = path.join(dir, '2026-12-16.tar.gz');
  try {
    await writeFile(existing, 'previous archive');
    await withServer(
      (request, response) => {
        if (request.method === 'HEAD') {
          response.setHeader('content-length', '100');
          response.end();
        } else if (request.url === '/2026-12-17.tar.gz') {
          response.statusCode = 503;
          response.end('unavailable');
        } else {
          response.end('short');
        }
      },
      async (baseUrl) => {
        await assert.rejects(fetchSnapshot('2026-12-16', dir, baseUrl), /size mismatch/);
        assert.equal(await readFile(existing, 'utf8'), 'previous archive');
        await absent(`${existing}.part`);
        await assert.rejects(fetchSnapshot('2026-12-17', dir, baseUrl), /GET .* failed: 503/);
        await absent(path.join(dir, '2026-12-17.tar.gz.part'));
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an interrupted GET removes the partially streamed file', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-fetch-'));
  try {
    await withServer(
      (request, response) => {
        response.setHeader('content-length', '100');
        if (request.method === 'HEAD') {
          response.end();
        } else {
          response.write('partial');
          response.destroy();
        }
      },
      async (baseUrl) => {
        await assert.rejects(fetchSnapshot('2026-12-16', dir, baseUrl));
        await absent(path.join(dir, '2026-12-16.tar.gz.part'));
        await absent(path.join(dir, '2026-12-16.tar.gz'));
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
