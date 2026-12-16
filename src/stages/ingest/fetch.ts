import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const SNAPSHOT_BASE = 'https://data.arbetsformedlingen.se/annonser/jobtechlinks';

export interface FetchResult {
  path: string;
  bytes: number;
  sha256: string;
}

export interface SnapshotHead {
  status: number;
  contentLength: number | null;
}

function snapshotUrl(date: string, baseUrl: string): string {
  return `${baseUrl}/${date}.tar.gz`;
}

/** HEAD only. A 404 is returned, not thrown; the caller decides what it means. */
export async function headSnapshot(date: string, baseUrl = SNAPSHOT_BASE): Promise<SnapshotHead> {
  const response = await fetch(snapshotUrl(date, baseUrl), { method: 'HEAD' });
  const value = response.headers.get('content-length');
  return {
    status: response.status,
    contentLength: value === null ? null : Number(value),
  };
}

export async function fetchSnapshot(
  date: string,
  rawDir: string,
  baseUrl = SNAPSHOT_BASE,
): Promise<FetchResult> {
  const url = snapshotUrl(date, baseUrl);
  const head = await headSnapshot(date, baseUrl);
  if (head.status === 404) {
    throw new Error(`${date} snapshot not published yet (expected after ~17:15 UTC)`);
  }
  if (head.status < 200 || head.status >= 300) {
    throw new Error(`HEAD ${url} failed: ${head.status}`);
  }
  const declared = head.contentLength;
  if (declared === null || !Number.isSafeInteger(declared) || declared <= 0) {
    throw new Error('HEAD returned no usable content-length');
  }

  await mkdir(rawDir, { recursive: true });
  const target = path.join(rawDir, `${date}.tar.gz`);
  const part = `${target}.part`;

  try {
    const response = await fetch(url);
    if (!response.ok || response.body === null) {
      throw new Error(`GET ${url} failed: ${response.status} ${response.statusText}`);
    }

    let bytes = 0;
    const hash = createHash('sha256');
    const digest = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        hash.update(chunk);
        callback(null, chunk);
      },
    });

    await pipeline(Readable.fromWeb(response.body), digest, createWriteStream(part));

    if (bytes !== declared) {
      throw new Error(
        `size mismatch for ${date}: received ${bytes} bytes, content-length said ${declared}`,
      );
    }

    const sha256 = hash.digest('hex');
    await rename(part, target);
    return { path: target, bytes, sha256 };
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}
