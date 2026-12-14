import { spawn } from 'node:child_process';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

const MEMBER = 'jobtechdev/minio/arkiv/output.json';

export interface ExtractResult {
  path: string;
  bytes: number;
}

export async function extractSnapshot(
  tarball: string,
  tmpDir: string,
  date: string,
): Promise<ExtractResult> {
  await mkdir(tmpDir, { recursive: true });
  const target = path.join(tmpDir, `${date}.jsonl`);
  const part = `${target}.part`;

  const output = await open(part, 'w');
  try {
    let exitCode: number;
    try {
      const child = spawn('tar', ['-xOzf', tarball, MEMBER], {
        stdio: ['ignore', output.fd, 'inherit'],
      });
      exitCode = await new Promise<number>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (signal !== null) {
            reject(new Error(`tar terminated by ${signal}`));
          } else {
            resolve(code ?? -1);
          }
        });
      });
    } finally {
      await output.close();
    }

    if (exitCode !== 0) {
      throw new Error(`tar exited with ${exitCode} extracting ${MEMBER} from ${tarball}`);
    }

    const { size } = await stat(part);
    if (size === 0) {
      throw new Error(`extracted ${MEMBER} is empty`);
    }

    await rename(part, target);
    return { path: target, bytes: size };
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  }
}
