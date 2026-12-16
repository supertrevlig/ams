import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openDb, type Db } from '../db.ts';
import { log } from '../log.ts';
import { dbPath } from '../paths.ts';

const DB_PATH = dbPath();
const LABEL_WIDTH = 13;
const numbers = new Intl.NumberFormat('en-US');

interface IngestRow {
  snapshot: string;
  startedAt: string;
  startedMs: number;
  finishedAt: string;
  finishedMs: number;
  inserted: number;
  updated: number;
  deleted: number;
}

interface UpdateInfo {
  durationMs: number;
  startedAt: string;
  finishedAt: string;
}

interface IngestInfo {
  snapshot: string;
  finishedAt: string;
  ageMs: number;
  inserted: number;
  updated: number;
  deleted: number;
}

interface FailedAttempt {
  snapshot: string;
  startedAt: string;
  error: string;
}

export interface StatusReport {
  database: string;
  now: string;
  ingest: IngestInfo | null;
  update: UpdateInfo | null;
  lastAttempt: FailedAttempt | null;
  ads: {
    total: number;
    lastSeenSnapshot: string | null;
  };
  documents: {
    ok: number;
    removed: number;
    failed: number;
    missing: number;
  };
  fulltext: {
    finishedAt: string | null;
  };
  requirements: {
    extracted: number;
    entryLevel: number;
    skillAds: number;
    finishedAt: string | null;
  };
  occupations: {
    assigned: number;
    unresolved: number;
    vectors: number;
    finishedAt: string | null;
  };
}

interface StatusArgs {
  json: boolean;
  help: boolean;
}

class StatusUsageError extends Error {}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function count(value: unknown): number {
  return Number(value ?? 0);
}

export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1_000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

export function formatAge(ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) {
    return 'just now';
  }
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${days}d ago` : `${days}d ${rest}h ago`;
}

async function latestIngest(connection: DuckDBConnection): Promise<IngestRow | null> {
  const reader = await connection.runAndReadAll(`
    SELECT
      strftime(run_date, '%Y-%m-%d'),
      strftime(started_at, '%Y-%m-%dT%H:%M:%SZ'),
      epoch_ms(started_at),
      strftime(finished_at, '%Y-%m-%dT%H:%M:%SZ'),
      epoch_ms(finished_at),
      inserted,
      updated,
      deleted
    FROM stage_runs
    WHERE stage = 'ingest' AND status = 'success'
    ORDER BY run_date DESC, finished_at DESC
    LIMIT 1
  `);
  const row = reader.getRows()[0];
  if (row === undefined) {
    return null;
  }
  const startedAt = text(row[1]);
  const finishedAt = text(row[3]);
  if (startedAt === null || finishedAt === null) {
    return null;
  }
  return {
    snapshot: String(row[0]),
    startedAt,
    startedMs: Number(row[2] ?? 0),
    finishedAt,
    finishedMs: Number(row[4] ?? 0),
    inserted: count(row[5]),
    updated: count(row[6]),
    deleted: count(row[7]),
  };
}

async function latestFailedAttempt(connection: DuckDBConnection): Promise<FailedAttempt | null> {
  const reader = await connection.runAndReadAll(`
    SELECT
      strftime(run_date, '%Y-%m-%d'),
      strftime(started_at, '%Y-%m-%dT%H:%M:%SZ'),
      coalesce(error, '')
    FROM stage_runs
    WHERE stage = 'ingest' AND status = 'failed'
      AND started_at > coalesce(
        (SELECT max(finished_at) FROM stage_runs WHERE stage = 'ingest' AND status = 'success'),
        TIMESTAMP '1970-01-01'
      )
    ORDER BY started_at DESC
    LIMIT 1
  `);
  const row = reader.getRows()[0];
  if (row === undefined) {
    return null;
  }
  return {
    snapshot: String(row[0]),
    startedAt: String(row[1]),
    error: String(row[2]),
  };
}

async function lastSuccess(
  connection: DuckDBConnection,
  stage: 'fulltext' | 'requirements' | 'occupations',
): Promise<string | null> {
  const reader = await connection.runAndReadAll(
    `SELECT strftime(max(finished_at), '%Y-%m-%dT%H:%M:%SZ')
     FROM stage_runs
     WHERE stage = $stage AND status = 'success'`,
    { stage },
  );
  return text(reader.getRows()[0]?.[0]);
}

export async function collectStatus(
  connection: DuckDBConnection,
  now: Date = new Date(),
  database: string = dbPath(),
): Promise<StatusReport> {
  const ingest = await latestIngest(connection);
  const lastAttempt = await latestFailedAttempt(connection);

  const ads = (await connection.runAndReadAll(`
    SELECT count(*), strftime(max(last_seen_snapshot), '%Y-%m-%d')
    FROM ads
  `)).getRows()[0];

  const documents = (await connection.runAndReadAll(`
    SELECT
      count(*) FILTER (WHERE status = 'ok'),
      count(*) FILTER (WHERE status = 'removed'),
      count(*) FILTER (WHERE status IS NOT NULL AND status NOT IN ('ok', 'removed')),
      count(*) FILTER (WHERE status IS NULL)
    FROM ad_documents
  `)).getRows()[0];

  const occupations = (await connection.runAndReadAll(`
    SELECT
      count(*),
      count(*) FILTER (WHERE concept_id IS NOT NULL),
      count(*) FILTER (WHERE concept_id IS NULL)
    FROM ad_occupations
  `)).getRows()[0];

  const vectors = (await connection.runAndReadAll(
    'SELECT count(*) FROM ad_embeddings',
  )).getRows()[0];

  const requirements = (await connection.runAndReadAll(`
    SELECT
      (SELECT count(*) FROM ad_requirements),
      (SELECT count(*) FROM ad_requirements WHERE entry_level),
      (SELECT count(DISTINCT ad_id) FROM ad_skills)
  `)).getRows()[0];

  const fulltextAt = await lastSuccess(connection, 'fulltext');
  const requirementsAt = await lastSuccess(connection, 'requirements');
  const occupationsAt = await lastSuccess(connection, 'occupations');
  const fulltextMs = fulltextAt === null ? null : Date.parse(fulltextAt);
  const requirementsMs =
    requirementsAt === null ? null : Date.parse(requirementsAt);
  const occupationsMs = occupationsAt === null ? null : Date.parse(occupationsAt);
  const enrichmentMs = [fulltextMs, requirementsMs, occupationsMs];
  const update =
    ingest !== null &&
    fulltextMs !== null &&
    requirementsMs !== null &&
    occupationsMs !== null &&
    fulltextMs > ingest.finishedMs &&
    requirementsMs > ingest.finishedMs &&
    occupationsMs > ingest.finishedMs
      ? {
          durationMs:
            Math.max(fulltextMs, requirementsMs, occupationsMs) -
            ingest.startedMs,
          startedAt: ingest.startedAt,
          finishedAt:
            enrichmentMs.every((value) => value !== null) &&
            Math.max(fulltextMs, requirementsMs, occupationsMs) ===
              occupationsMs
              ? occupationsAt!
              : Math.max(fulltextMs, requirementsMs) === requirementsMs
                ? requirementsAt!
                : fulltextAt!,
        }
      : null;

  return {
    database,
    now: now.toISOString(),
    ingest:
      ingest === null
        ? null
        : {
            snapshot: ingest.snapshot,
            finishedAt: ingest.finishedAt,
            ageMs: now.getTime() - ingest.finishedMs,
            inserted: ingest.inserted,
            updated: ingest.updated,
            deleted: ingest.deleted,
          },
    update,
    lastAttempt,
    ads: {
      total: count(ads?.[0]),
      lastSeenSnapshot: text(ads?.[1]),
    },
    documents: {
      ok: count(documents?.[0]),
      removed: count(documents?.[1]),
      failed: count(documents?.[2]),
      missing: count(documents?.[3]),
    },
    fulltext: {
      finishedAt: fulltextAt,
    },
    requirements: {
      extracted: count(requirements?.[0]),
      entryLevel: count(requirements?.[1]),
      skillAds: count(requirements?.[2]),
      finishedAt: requirementsAt,
    },
    occupations: {
      assigned: count(occupations?.[1]),
      unresolved: count(occupations?.[2]),
      vectors: count(vectors?.[0]),
      finishedAt: occupationsAt,
    },
  };
}

function label(name: string, value: string): string {
  return `${name.padEnd(LABEL_WIDTH)}${value}`;
}

function timestamp(value: string | null): string {
  if (value === null) {
    return 'never';
  }
  return `${value.slice(0, 10)} ${value.slice(11, 16)} UTC`;
}

export function renderText(report: StatusReport): string {
  const lines: string[] = [];
  lines.push(label('database', report.database));
  if (report.ingest === null) {
    lines.push(label('snapshot', 'none'));
    lines.push(label('ads', numbers.format(report.ads.total)));
    lines.push('');
    lines.push(label('run', 'ams ingest'));
  } else {
    lines.push(label('snapshot', report.ingest.snapshot));
    lines.push(
      label(
        'ingested',
        `${timestamp(report.ingest.finishedAt)}  (${formatAge(report.ingest.ageMs)})`,
      ),
    );
    lines.push(
      label(
        'update',
        report.update === null ? 'pending' : formatDuration(report.update.durationMs),
      ),
    );
    lines.push(
      label(
        'delta',
        `+${numbers.format(report.ingest.inserted)} inserted · ${numbers.format(report.ingest.deleted)} deleted`,
      ),
    );
    lines.push(label('ads', numbers.format(report.ads.total)));
  }

  lines.push('');
  lines.push(
    label(
      'fulltext',
      `ok ${numbers.format(report.documents.ok)} · removed ${numbers.format(report.documents.removed)} · failed ${numbers.format(report.documents.failed)} · missing ${numbers.format(report.documents.missing)}`,
    ),
  );
  lines.push(`${' '.repeat(LABEL_WIDTH)}last success ${timestamp(report.fulltext.finishedAt)}`);

  const total = report.ads.total;
  const requirementsPercent =
    total === 0 ? 0 : (report.requirements.extracted / total) * 100;
  lines.push(
    label(
      'requirements',
      `${numbers.format(report.requirements.extracted)} extracted (${requirementsPercent.toFixed(1)}%) · ${numbers.format(report.requirements.entryLevel)} entry level · ${numbers.format(report.requirements.skillAds)} with skills`,
    ),
  );
  lines.push(
    `${' '.repeat(LABEL_WIDTH)}last success ${timestamp(report.requirements.finishedAt)}`,
  );
  const percent = total === 0 ? 0 : (report.occupations.assigned / total) * 100;
  lines.push(
    label(
      'occupations',
      `${numbers.format(report.occupations.assigned)} assigned (${percent.toFixed(1)}%) · ${numbers.format(report.occupations.unresolved)} unresolved · ${numbers.format(report.occupations.vectors)} vectors`,
    ),
  );
  lines.push(
    `${' '.repeat(LABEL_WIDTH)}last success ${timestamp(report.occupations.finishedAt)}`,
  );

  if (report.ingest !== null && report.ads.lastSeenSnapshot !== report.ingest.snapshot) {
    lines.push('');
    lines.push(
      label(
        'warning',
        `ads last seen ${report.ads.lastSeenSnapshot ?? 'none'}, ingest ${report.ingest.snapshot}`,
      ),
    );
  }

  if (report.lastAttempt !== null) {
    lines.push('');
    lines.push(
      label(
        'last try',
        `${timestamp(report.lastAttempt.startedAt)}  failed: ${report.lastAttempt.error}`,
      ),
    );
  }

  return lines.join('\n');
}

export function statusPayload(report: StatusReport): Record<string, unknown> {
  return {
    database: report.database,
    now: report.now,
    ingest:
      report.ingest === null
        ? null
        : {
            snapshot: report.ingest.snapshot,
            finished_at: report.ingest.finishedAt,
            age_ms: report.ingest.ageMs,
            inserted: report.ingest.inserted,
            updated: report.ingest.updated,
            deleted: report.ingest.deleted,
          },
    update:
      report.update === null
        ? null
        : {
            duration_ms: report.update.durationMs,
            started_at: report.update.startedAt,
            finished_at: report.update.finishedAt,
          },
    last_attempt:
      report.lastAttempt === null
        ? null
        : {
            snapshot: report.lastAttempt.snapshot,
            started_at: report.lastAttempt.startedAt,
            error: report.lastAttempt.error,
          },
    ads: {
      total: report.ads.total,
      last_seen_snapshot: report.ads.lastSeenSnapshot,
    },
    documents: report.documents,
    fulltext: {
      finished_at: report.fulltext.finishedAt,
    },
    requirements: {
      extracted: report.requirements.extracted,
      entry_level: report.requirements.entryLevel,
      skill_ads: report.requirements.skillAds,
      finished_at: report.requirements.finishedAt,
    },
    occupations: {
      assigned: report.occupations.assigned,
      unresolved: report.occupations.unresolved,
      vectors: report.occupations.vectors,
      finished_at: report.occupations.finishedAt,
    },
  };
}

export function renderJson(report: StatusReport): string {
  return JSON.stringify(statusPayload(report), null, 2);
}

function parseStatusArgs(argv: string[]): StatusArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new StatusUsageError(error instanceof Error ? error.message : String(error));
  }
  return {
    json: parsed.values.json === true,
    help: parsed.values.help === true,
  };
}

export function statusUsage(): string {
  return `Usage: ams status [options]

Read-only summary of the last ingest and the current database.

Options:
  --json       machine-readable output
  -h, --help   show this help`;
}

export async function runStatus(argv: string[]): Promise<number> {
  let args: StatusArgs;
  try {
    args = parseStatusArgs(argv);
  } catch (error) {
    if (error instanceof StatusUsageError) {
      log.error(error.message);
      console.error(statusUsage());
      return 2;
    }
    log.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  if (args.help) {
    console.log(statusUsage());
    return 0;
  }

  if (!existsSync(DB_PATH)) {
    log.error(`database not found: ${DB_PATH}`);
    return 1;
  }

  let db: Db;
  try {
    db = await openDb({ path: DB_PATH, readOnly: true });
  } catch (error) {
    log.error(`could not open ${DB_PATH}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  try {
    const report = await collectStatus(db.connection, new Date(), DB_PATH);
    console.log(args.json ? renderJson(report) : renderText(report));
    return 0;
  } catch (error) {
    log.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    db.close();
  }
}
