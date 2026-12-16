export interface StageOptions {
  date: string;
  dryRun: boolean;
  limit?: number;
  refresh?: boolean;
  refreshTaxonomy?: boolean;
  refreshEmbeddings?: boolean;
  refreshSkills?: boolean;
}

export interface StageReport {
  snapshot: string;
  records: number;
  inserted: number;
  updated: number;
  deleted: number;
  rejected: number;
  adsTotal: number;
  durationMs: number;
  rawPath?: string;
  rawBytes?: number;
  metrics?: Array<[label: string, value: string]>;
}

export type Stage = (options: StageOptions) => Promise<StageReport>;

type Level = 'info' | 'warn' | 'error';

function emit(level: Level, message: string, fields?: Record<string, unknown>): void {
  const parts = [`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)}`, message];
  if (fields !== undefined) {
    for (const [key, value] of Object.entries(fields)) {
      parts.push(`${key}=${String(value)}`);
    }
  }
  console.error(parts.join(' '));
}

export const log = {
  info(message: string, fields?: Record<string, unknown>): void {
    emit('info', message, fields);
  },
  warn(message: string, fields?: Record<string, unknown>): void {
    emit('warn', message, fields);
  },
  error(message: string, fields?: Record<string, unknown>): void {
    emit('error', message, fields);
  },
};

const numbers = new Intl.NumberFormat('en-US');

function row(label: string, value: string): string {
  return `${label.padEnd(13)}${value}`;
}

export function printReport(report: StageReport): void {
  const lines = [
    row('snapshot', report.snapshot),
    row('records', numbers.format(report.records)),
    row(
      'inserted',
      `${numbers.format(report.inserted)}   updated ${numbers.format(report.updated)}   deleted ${numbers.format(report.deleted)}`,
    ),
    row('rejected', numbers.format(report.rejected)),
    row('ads total', numbers.format(report.adsTotal)),
    row('duration', `${(report.durationMs / 1000).toFixed(1)}s`),
  ];
  if (report.rawPath !== undefined) {
    const size =
      report.rawBytes === undefined ? '' : ` (${Math.floor(report.rawBytes / 1_000_000)} MB)`;
    lines.push(row('raw kept', `${report.rawPath}${size}`));
  }
  for (const [label, value] of report.metrics ?? []) {
    lines.push(row(label, value));
  }
  console.log(lines.join('\n'));
}
