import { mkdir, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';

export interface DbOptions {
  path: string;
  readOnly?: boolean;
  threads?: number;
  memoryLimit?: string;
}

export interface Db {
  connection: DuckDBConnection;
  close(): void;
}

const MIGRATIONS_DIR = path.join(import.meta.dirname, '..', 'migrations');

export async function openDb(options: DbOptions): Promise<Db> {
  if (options.path !== ':memory:') {
    await mkdir(path.dirname(options.path), { recursive: true });
  }
  const instance = await DuckDBInstance.create(
    options.path,
    options.readOnly === true ? { access_mode: 'READ_ONLY' } : {},
  );
  const connection = await instance.connect();
  try {
    await connection.run(`SET threads = ${Math.max(1, Math.floor(options.threads ?? 4))}`);
    await connection.run(`SET memory_limit = '${options.memoryLimit ?? '4GB'}'`);
    await connection.run("SET TimeZone = 'UTC'");
    if (options.readOnly !== true) {
      await migrate(connection);
    }
  } catch (error) {
    connection.closeSync();
    instance.closeSync();
    throw error;
  }
  return {
    connection,
    close() {
      connection.closeSync();
      instance.closeSync();
    },
  };
}

async function migrate(connection: DuckDBConnection): Promise<void> {
  await connection.run(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL
    )
  `);
  const reader = await connection.runAndReadAll('SELECT version FROM schema_migrations');
  const applied = new Set(reader.getRows().map(([version]) => Number(version)));

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((file) => /^\d+_.*\.sql$/.test(file))
    .sort((a, b) => a.localeCompare(b));

  for (const file of files) {
    const version = Number.parseInt(file, 10);
    if (applied.has(version)) {
      continue;
    }
    const sql = await readFile(path.join(MIGRATIONS_DIR, file), 'utf8');
    await connection.run('BEGIN');
    try {
      const statements = await connection.extractStatements(sql);
      for (let index = 0; index < statements.count; index++) {
        const prepared = await statements.prepare(index);
        try {
          await prepared.run();
        } finally {
          prepared.destroySync();
        }
      }
      await connection.run(
        'INSERT INTO schema_migrations (version, applied_at) VALUES ($version, current_timestamp::TIMESTAMP)',
        { version },
      );
      await connection.run('COMMIT');
    } catch (error) {
      await connection.run('ROLLBACK');
      throw new Error(`migration ${file} failed`, { cause: error });
    }
  }
}
