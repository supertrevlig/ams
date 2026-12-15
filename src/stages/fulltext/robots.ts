import type { DuckDBConnection } from '@duckdb/node-api';
import type { RobotsStore } from './crawl.ts';

export function createRobotsStore(connection: DuckDBConnection): RobotsStore {
  return {
    async get(host: string): Promise<string | null> {
      const reader = await connection.runAndReadAll(
        `SELECT body FROM fulltext_robots
         WHERE host = $host AND fetched_at > current_timestamp - INTERVAL 24 HOUR`,
        { host },
      );
      const row = reader.getRows()[0];
      return row === undefined ? null : String(row[0]);
    },

    async set(host: string, body: string): Promise<void> {
      await connection.run(
        `INSERT OR REPLACE INTO fulltext_robots (host, body, fetched_at)
         VALUES ($host, $body, current_timestamp)`,
        { host, body },
      );
    },
  };
}
