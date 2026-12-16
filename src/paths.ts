import os from 'node:os';
import path from 'node:path';

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== '' ? value : undefined;
}

// One root for the database, raw tarballs, temporary files and model cache.
// AMS_DATA_DIR wins; otherwise the XDG data directory; otherwise ~/.local/share/ams.
export function dataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const explicit = nonEmpty(env.AMS_DATA_DIR);
  if (explicit !== undefined) {
    return path.resolve(explicit);
  }
  const xdg = nonEmpty(env.XDG_DATA_HOME);
  if (xdg !== undefined && path.isAbsolute(xdg)) {
    return path.join(xdg, 'ams');
  }
  return path.join(home, '.local', 'share', 'ams');
}

export function dbPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, home), 'jobad.duckdb');
}

export function rawDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, home), 'raw');
}

export function tmpDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, home), 'tmp');
}

export function modelDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  return path.join(dataDir(env, home), 'models');
}
