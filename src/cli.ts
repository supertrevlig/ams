#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { log, printReport, type Stage } from './log.ts';
import { runSearch } from './search/index.ts';
import { runList } from './search/list.ts';
import { runShow } from './show/index.ts';
import { runStatus } from './status/index.ts';
import { run as runFulltext } from './stages/fulltext/index.ts';
import { run as runIngest } from './stages/ingest/index.ts';
import { run as runOccupations } from './stages/occupations/index.ts';
import { run as runRequirements } from './stages/requirements/index.ts';
import { runUpdate } from './update/index.ts';

// One line per stage. Adding a stage means adding its folder and this entry.
const stages: Record<string, Stage> = {
  fulltext: runFulltext,
  ingest: runIngest,
  occupations: runOccupations,
  requirements: runRequirements,
};

const stockholmDate = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function todayStockholm(): string {
  return stockholmDate.format(new Date());
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function printUsage(): void {
  const names = Object.keys(stages).sort();
  const list = names.length === 0 ? '  (none yet)' : names.map((name) => `  ${name}`).join('\n');
  console.log(`Usage: ams <stage> [options]

Stages:
${list}

Commands:
  search "query"      semantic ad search (ams search --help)
  list                list ads by posted date (ams list --help)
  show <ad-id>        full ad details (ams show --help)
  status              database snapshot and pipeline summary
  update              advance one snapshot (ams update --help)

Options:
  --date YYYY-MM-DD   snapshot date (default: today, Europe/Stockholm)
  --dry-run           report only, write nothing
  --limit N           stop after N documents or ads (fulltext, occupations, requirements)
  --refresh           refetch or re-extract (fulltext, occupations, requirements)
  --refresh-taxonomy  refetch the JobTech Taxonomy (occupations)
  --refresh-embeddings  re-embed every ad and concept (occupations)
  --refresh-skills    refetch the skill catalog (requirements)
  -h, --help          show this help`);
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (argv[0] === 'search') {
    return runSearch(argv.slice(1));
  }
  if (argv[0] === 'list') {
    return runList(argv.slice(1));
  }
  if (argv[0] === 'status') {
    return runStatus(argv.slice(1));
  }
  if (argv[0] === 'show') {
    return runShow(argv.slice(1));
  }
  if (argv[0] === 'update') {
    return runUpdate(argv.slice(1));
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals: true,
      options: {
        date: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        limit: { type: 'string' },
        refresh: { type: 'boolean', default: false },
        'refresh-taxonomy': { type: 'boolean', default: false },
        'refresh-embeddings': { type: 'boolean', default: false },
        'refresh-skills': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    log.error(error instanceof Error ? error.message : String(error));
    printUsage();
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help === true) {
    printUsage();
    return 0;
  }
  if (positionals.length === 0) {
    printUsage();
    return 2;
  }

  const [name, ...extra] = positionals;
  if (extra.length > 0) {
    log.error(`unexpected arguments: ${extra.join(' ')}`);
    return 2;
  }

  const stage = stages[name];
  if (stage === undefined) {
    log.error(`unknown stage: ${name}`);
    printUsage();
    return 2;
  }

  const date = values.date ?? todayStockholm();
  if (!isIsoDate(date)) {
    log.error(`invalid --date: ${date} (expected YYYY-MM-DD)`);
    return 2;
  }

  let limit: number | undefined;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      log.error(`invalid --limit: ${values.limit} (expected a positive integer)`);
      return 2;
    }
  }

  const report = await stage({
    date,
    dryRun: values['dry-run'],
    limit,
    refresh: values.refresh,
    refreshTaxonomy: values['refresh-taxonomy'],
    refreshEmbeddings: values['refresh-embeddings'],
    refreshSkills: values['refresh-skills'],
  });
  printReport(report);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    log.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  },
);
