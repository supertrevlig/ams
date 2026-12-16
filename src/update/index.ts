import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openDb } from '../db.ts';
import { log, type StageOptions, type StageReport } from '../log.ts';
import { headSnapshot, type SnapshotHead } from '../stages/ingest/fetch.ts';
import { run as runIngest } from '../stages/ingest/index.ts';
import { run as runFulltext } from '../stages/fulltext/index.ts';
import { run as runOccupations } from '../stages/occupations/index.ts';
import { run as runRequirements } from '../stages/requirements/index.ts';
import {
  collectStatus,
  renderText,
  statusPayload,
  type StatusReport,
} from '../status/index.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const LABEL_WIDTH = 12;

export interface UpdateDeps {
  dbPath: string;
  headSnapshot: (date: string) => Promise<SnapshotHead>;
  runIngest: (options: StageOptions) => Promise<StageReport>;
  runFulltext: (options: StageOptions) => Promise<StageReport>;
  runRequirements: (options: StageOptions) => Promise<StageReport>;
  runOccupations: (options: StageOptions) => Promise<StageReport>;
}

type StageName = 'ingest' | 'fulltext' | 'requirements' | 'occupations';
type Phase = 'repair' | 'advance';

interface StageOutcome {
  stage: StageName;
  phase: Phase;
  ok: boolean;
  duration_ms: number;
  report?: StageReport;
  error?: string;
}

interface UpdateArgs {
  json: boolean;
  dryRun: boolean;
  date: string | null;
  help: boolean;
}

type UpdateResult =
  | 'ingested'
  | 'no_snapshot'
  | 'dry_run'
  | 'no_ingest'
  | 'failed'
  | 'date_conflict';

interface UpdatePayload {
  from: string | null;
  to: string | null;
  result: UpdateResult;
  available: boolean | null;
  next_available: boolean | null;
  enrichment_stale: boolean;
  stages: StageOutcome[];
  status: Record<string, unknown> | null;
  message?: string;
}

type Availability =
  | { kind: 'available' }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

class UpdateUsageError extends Error {}

class StageRunError extends Error {
  readonly outcome: StageOutcome;

  constructor(outcome: StageOutcome) {
    super(`${outcome.stage} failed: ${outcome.error ?? 'unknown error'}`);
    this.outcome = outcome;
  }
}

const defaultDeps: UpdateDeps = {
  dbPath: DB_PATH,
  headSnapshot,
  runIngest,
  runFulltext,
  runRequirements,
  runOccupations,
};

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function nextDate(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + 1);
  return parsed.toISOString().slice(0, 10);
}

export function isEnrichmentStale(status: StatusReport): boolean {
  if (status.ingest === null) {
    return false;
  }
  const ingestAt = status.ingest.finishedAt;
  return (
    status.fulltext.finishedAt === null ||
    status.fulltext.finishedAt < ingestAt ||
    status.requirements.finishedAt === null ||
    status.requirements.finishedAt < ingestAt ||
    status.occupations.finishedAt === null ||
    status.occupations.finishedAt < ingestAt
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readStatus(dbPath: string): Promise<StatusReport | null> {
  if (!existsSync(dbPath)) {
    return null;
  }
  const db = await openDb({ path: dbPath, readOnly: true });
  try {
    return await collectStatus(db.connection);
  } finally {
    db.close();
  }
}

async function checkAvailability(
  deps: UpdateDeps,
  date: string,
): Promise<Availability> {
  try {
    const head = await deps.headSnapshot(date);
    if (head.status === 200) {
      return { kind: 'available' };
    }
    if (head.status === 404) {
      return { kind: 'missing' };
    }
    return { kind: 'error', message: `HTTP ${head.status}` };
  } catch (error) {
    return { kind: 'error', message: message(error) };
  }
}

async function runStage(
  deps: UpdateDeps,
  stages: StageOutcome[],
  stage: StageName,
  phase: Phase,
  date: string,
): Promise<StageReport> {
  const started = Date.now();
  const options: StageOptions = { date, dryRun: false };
  try {
    const report =
      stage === 'ingest'
        ? await deps.runIngest(options)
        : stage === 'fulltext'
          ? await deps.runFulltext(options)
          : stage === 'requirements'
            ? await deps.runRequirements(options)
            : await deps.runOccupations(options);
    stages.push({
      stage,
      phase,
      ok: true,
      duration_ms: Date.now() - started,
      report,
    });
    return report;
  } catch (error) {
    const outcome: StageOutcome = {
      stage,
      phase,
      ok: false,
      duration_ms: Date.now() - started,
      error: message(error),
    };
    stages.push(outcome);
    throw new StageRunError(outcome);
  }
}

function label(name: string, value: string): string {
  return `${name.padEnd(LABEL_WIDTH)}${value}`;
}

function basePayload(
  result: UpdateResult,
  from: string | null,
  to: string | null,
): UpdatePayload {
  return {
    from,
    to,
    result,
    available: null,
    next_available: null,
    enrichment_stale: false,
    stages: [],
    status: null,
  };
}

function emit(args: UpdateArgs, payload: UpdatePayload, text: string): void {
  console.log(args.json ? JSON.stringify(payload, null, 2) : text);
}

function noIngest(args: UpdateArgs): number {
  const text = [
    'no snapshot ingested yet',
    'run: node src/cli.ts update --date YYYY-MM-DD',
  ].join('\n');
  emit(
    args,
    {
      ...basePayload('no_ingest', null, null),
      message: 'no snapshot ingested yet; run node src/cli.ts update --date YYYY-MM-DD',
    },
    text,
  );
  return 1;
}

function dateConflict(args: UpdateArgs, snapshot: string, status: StatusReport): number {
  const text = [
    `database already has snapshot ${snapshot}`,
    'run: node src/cli.ts update',
  ].join('\n');
  emit(
    args,
    {
      ...basePayload('date_conflict', snapshot, null),
      status: statusPayload(status),
      message: `database already has snapshot ${snapshot}; run update without --date`,
    },
    text,
  );
  return 2;
}

function dryRun(
  args: UpdateArgs,
  from: string | null,
  to: string,
  availability: Availability,
  stale: boolean,
  status: StatusReport | null,
): number {
  const available =
    availability.kind === 'available'
      ? 'yes'
      : availability.kind === 'missing'
        ? 'no'
        : `error: ${availability.message}`;
  const enrichment = stale ? 'stale; fulltext and occupations run first' : 'current';
  const text = [
    label('from', from ?? 'none'),
    label('to', to),
    label('available', available),
    label('enrichment', enrichment),
  ].join('\n');
  emit(
    args,
    {
      ...basePayload('dry_run', from, to),
      available:
        availability.kind === 'available'
          ? true
          : availability.kind === 'missing'
            ? false
            : null,
      enrichment_stale: stale,
      status: status === null ? null : statusPayload(status),
      ...(availability.kind === 'error' ? { message: availability.message } : {}),
    },
    text,
  );
  return availability.kind === 'error' ? 1 : 0;
}

function noSnapshot(
  args: UpdateArgs,
  from: string,
  to: string,
  stale: boolean,
  stages: StageOutcome[],
  status: StatusReport | null,
): number {
  const body = status === null ? '' : renderText(status);
  const nextLine = label('next', `${to} is not available yet`);
  const text = body === '' ? nextLine : `${body}\n\n${nextLine}`;
  emit(
    args,
    {
      ...basePayload('no_snapshot', from, to),
      available: false,
      enrichment_stale: stale,
      stages,
      status: status === null ? null : statusPayload(status),
    },
    text,
  );
  return 0;
}

function ingested(
  args: UpdateArgs,
  from: string | null,
  to: string,
  stale: boolean,
  stages: StageOutcome[],
  status: StatusReport | null,
  next: string,
  nextAvailability: Availability,
): number {
  let nextText: string;
  let nextAvailable: boolean | null;
  if (nextAvailability.kind === 'available') {
    nextText = `${next} is available; run \`node src/cli.ts update\` again`;
    nextAvailable = true;
  } else if (nextAvailability.kind === 'missing') {
    nextText = `up to date through ${to}`;
    nextAvailable = false;
  } else {
    nextText = `could not check ${next}: ${nextAvailability.message}`;
    nextAvailable = null;
  }

  const body = status === null ? '' : renderText(status);
  const nextLine = label('next', nextText);
  const text = body === '' ? nextLine : `${body}\n\n${nextLine}`;
  emit(
    args,
    {
      ...basePayload('ingested', from, to),
      available: true,
      next_available: nextAvailable,
      enrichment_stale: stale,
      stages,
      status: status === null ? null : statusPayload(status),
      ...(nextAvailability.kind === 'error' ? { message: nextAvailability.message } : {}),
    },
    text,
  );
  return 0;
}

function failed(
  args: UpdateArgs,
  from: string | null,
  to: string | null,
  stale: boolean,
  stages: StageOutcome[],
  status: StatusReport | null,
  error: string,
  available: boolean | null,
): number {
  const failedStage = stages.find((stage) => !stage.ok);
  const detail = failedStage === undefined ? error : `${failedStage.stage} failed: ${failedStage.error}`;
  const body = status === null ? '' : renderText(status);
  const stoppedLine = label('stopped', `${detail}; run \`node src/cli.ts update\` again`);
  const text = body === '' ? stoppedLine : `${body}\n\n${stoppedLine}`;
  emit(
    args,
    {
      ...basePayload('failed', from, to),
      available,
      enrichment_stale: stale,
      stages,
      status: status === null ? null : statusPayload(status),
      message: detail,
    },
    text,
  );
  return 1;
}

function parseUpdateArgs(argv: string[]): UpdateArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: false,
      options: {
        date: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new UpdateUsageError(message(error));
  }
  const date = parsed.values.date ?? null;
  if (date !== null && !isIsoDate(date)) {
    throw new UpdateUsageError(`invalid --date: ${date} (expected YYYY-MM-DD)`);
  }
  return {
    json: parsed.values.json === true,
    dryRun: parsed.values['dry-run'] === true,
    date,
    help: parsed.values.help === true,
  };
}

export function updateUsage(): string {
  return `Usage: node src/cli.ts update [options]

Advance the database by one snapshot: check the next date, run ingest,
full text, requirements and occupations, then report whether another
snapshot is waiting.

Options:
  --date YYYY-MM-DD  bootstrap an empty database at this snapshot (one time)
  --dry-run          show the next date and availability, run nothing
  --json             machine-readable output
  -h, --help         show this help`;
}

export async function runUpdate(
  argv: string[],
  deps: UpdateDeps = defaultDeps,
): Promise<number> {
  let args: UpdateArgs;
  try {
    args = parseUpdateArgs(argv);
  } catch (error) {
    if (error instanceof UpdateUsageError) {
      log.error(error.message);
      console.error(updateUsage());
      return 2;
    }
    log.error(message(error));
    return 1;
  }

  if (args.help) {
    console.log(updateUsage());
    return 0;
  }

  let status: StatusReport | null;
  try {
    status = await readStatus(deps.dbPath);
  } catch (error) {
    log.error(`could not read ${deps.dbPath}: ${message(error)}`);
    return 1;
  }

  if (status === null || status.ingest === null) {
    if (args.date === null) {
      return noIngest(args);
    }
    if (args.dryRun) {
      const availability = await checkAvailability(deps, args.date);
      return dryRun(args, null, args.date, availability, false, status);
    }

    const stages: StageOutcome[] = [];
    try {
      const availability = await checkAvailability(deps, args.date);
      if (availability.kind === 'error') {
        log.error(`could not check ${args.date}: ${availability.message}`);
        return failed(args, null, args.date, false, stages, status, availability.message, null);
      }
      if (availability.kind === 'missing') {
        const error = `requested snapshot ${args.date} is not available`;
        log.error(error);
        return failed(args, null, args.date, false, stages, status, error, false);
      }

      await runStage(deps, stages, 'ingest', 'advance', args.date);
      await runStage(deps, stages, 'fulltext', 'advance', args.date);
      await runStage(deps, stages, 'requirements', 'advance', args.date);
      await runStage(deps, stages, 'occupations', 'advance', args.date);

      const finalStatus = await readStatus(deps.dbPath);
      const next = nextDate(args.date);
      const nextAvailability = await checkAvailability(deps, next);
      return ingested(
        args,
        null,
        args.date,
        false,
        stages,
        finalStatus,
        next,
        nextAvailability,
      );
    } catch (error) {
      log.error(message(error));
      const finalStatus = await readStatus(deps.dbPath).catch(() => null);
      return failed(
        args,
        null,
        args.date,
        false,
        stages,
        finalStatus,
        message(error),
        true,
      );
    }
  }

  const last = status.ingest.snapshot;

  if (args.date !== null) {
    return dateConflict(args, last, status);
  }

  const stale = isEnrichmentStale(status);
  const to = nextDate(last);

  if (args.dryRun) {
    const availability = await checkAvailability(deps, to);
    return dryRun(args, last, to, availability, stale, status);
  }

  const stages: StageOutcome[] = [];
  try {
    if (stale) {
      await runStage(deps, stages, 'fulltext', 'repair', last);
      await runStage(deps, stages, 'requirements', 'repair', last);
      await runStage(deps, stages, 'occupations', 'repair', last);
    }

    const availability = await checkAvailability(deps, to);
    if (availability.kind === 'error') {
      log.error(`could not check ${to}: ${availability.message}`);
      const finalStatus = await readStatus(deps.dbPath).catch(() => null);
      return failed(
        args,
        last,
        to,
        stale,
        stages,
        finalStatus,
        availability.message,
        null,
      );
    }
    if (availability.kind === 'missing') {
      const finalStatus = await readStatus(deps.dbPath);
      return noSnapshot(args, last, to, stale, stages, finalStatus);
    }

    await runStage(deps, stages, 'ingest', 'advance', to);
    await runStage(deps, stages, 'fulltext', 'advance', to);
    await runStage(deps, stages, 'requirements', 'advance', to);
    await runStage(deps, stages, 'occupations', 'advance', to);

    const finalStatus = await readStatus(deps.dbPath);
    const next = nextDate(to);
    const nextAvailability = await checkAvailability(deps, next);
    return ingested(
      args,
      last,
      to,
      stale,
      stages,
      finalStatus,
      next,
      nextAvailability,
    );
  } catch (error) {
    log.error(message(error));
    const finalStatus = await readStatus(deps.dbPath).catch(() => null);
    return failed(args, last, to, stale, stages, finalStatus, message(error), true);
  }
}
