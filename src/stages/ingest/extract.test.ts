import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { extractSnapshot } from './extract.ts';

const exec = promisify(execFile);
const MEMBER = 'jobtechdev/minio/arkiv/output.json';

async function archive(dir: string, member: string, contents: string): Promise<string> {
  const source = path.join(dir, 'source');
  await mkdir(path.dirname(path.join(source, member)), { recursive: true });
  await writeFile(path.join(source, member), contents);
  const tarball = path.join(dir, 'snapshot.tar.gz');
  await exec('tar', ['-czf', tarball, '-C', source, member]);
  return tarball;
}

async function absent(file: string): Promise<void> {
  await assert.rejects(access(file), { code: 'ENOENT' });
}

test('extracts the synthetic JSONL member and renames it atomically', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-extract-'));
  try {
    const contents = '{"id":"fixture-1"}\n{"id":"fixture-2"}\n';
    const tarball = await archive(dir, MEMBER, contents);
    const result = await extractSnapshot(tarball, path.join(dir, 'tmp'), '2026-12-16');
    assert.equal(result.path, path.join(dir, 'tmp', '2026-12-16.jsonl'));
    assert.equal(result.bytes, Buffer.byteLength(contents));
    assert.equal(await readFile(result.path, 'utf8'), contents);
    await absent(`${result.path}.part`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('missing members and invalid tarballs remove partial files but preserve a prior extraction', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-extract-'));
  try {
    const tarball = await archive(dir, 'other.json', '{"id":"other"}\n');
    const tmp = path.join(dir, 'tmp');
    await mkdir(tmp);
    const target = path.join(tmp, '2026-12-16.jsonl');
    await writeFile(target, 'previous extraction');
    await assert.rejects(extractSnapshot(tarball, tmp, '2026-12-16'), /tar exited with/);
    assert.equal(await readFile(target, 'utf8'), 'previous extraction');
    await absent(`${target}.part`);

    const invalid = path.join(dir, 'invalid.tar.gz');
    await writeFile(invalid, 'not a gzip archive');
    await assert.rejects(extractSnapshot(invalid, tmp, '2026-12-16'), /tar exited with/);
    assert.equal(await readFile(target, 'utf8'), 'previous extraction');
    await absent(`${target}.part`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an empty archive member is rejected and the partial file is removed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ams-extract-'));
  try {
    const tarball = await archive(dir, MEMBER, '');
    const tmp = path.join(dir, 'tmp');
    await assert.rejects(extractSnapshot(tarball, tmp, '2026-12-16'), /is empty/);
    await absent(path.join(tmp, '2026-12-16.jsonl.part'));
    await absent(path.join(tmp, '2026-12-16.jsonl'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
