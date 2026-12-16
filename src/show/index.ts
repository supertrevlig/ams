import { existsSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { openDb, type Db } from '../db.ts';
import { log } from '../log.ts';
import { displayLinks, normalizeHttpUrl } from '../url.ts';

const DATA_DIR = path.join(import.meta.dirname, '..', '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'jobad.duckdb');
const LABEL_WIDTH = 13;

export interface ShowDeps {
  dbPath: string;
}

interface ShowArgs {
  id: string;
  json: boolean;
  help: boolean;
}

interface LastEvent {
  event: string;
  snapshot: string;
}

class ShowUsageError extends Error {}

const AD_QUERY = `
  SELECT
    a.id,
    a.headline,
    a.employer_name,
    a.employer_url,
    a.url,
    a.identifier,
    a.employment_type,
    strftime(a.date_posted, '%Y-%m-%d') AS date_posted,
    strftime(a.valid_through, '%Y-%m-%d') AS valid_through,
    strftime(a.application_deadline, '%Y-%m-%dT%H:%M:%SZ') AS application_deadline,
    strftime(a.published_at, '%Y-%m-%dT%H:%M:%SZ') AS published_at,
    strftime(a.first_seen, '%Y-%m-%dT%H:%M:%SZ') AS first_seen,
    a.detected_language,
    a.is_valid,
    a.ssyk_lvl4,
    a.occupation,
    json_extract_string(a.occupation, '$.occupationalCategory.codeValue') AS source_concept_id,
    json_extract_string(a.occupation, '$.name') AS source_name,
    a.brief_description,
    a.source_links,
    a.workplace_addresses,
    a.text_enrichments_results,
    a.canonical_hash,
    a.text_hash,
    a.resolution_hash,
    strftime(a.first_seen_snapshot, '%Y-%m-%d') AS first_seen_snapshot,
    strftime(a.last_seen_snapshot, '%Y-%m-%d') AS last_seen_snapshot,
    o.concept_id,
    o.occupation_name,
    o.ssyk_lvl4 AS occupation_ssyk,
    o.ssyk_label,
    o.isco_lvl4,
    o.isco_label,
    o.occupation_field,
    o.method,
    o.confidence,
    o.flags,
    strftime(o.assigned_at, '%Y-%m-%dT%H:%M:%SZ') AS assigned_at,
    d.doc_key,
    d.kind AS document_kind,
    d.target_url,
    d.source_url,
    d.status AS document_status,
    d.http_status,
    d.lang AS document_lang,
    d.headline AS document_headline,
    d.employer_name AS document_employer_name,
    d.application_url,
    d.content_hash AS document_content_hash,
    strftime(d.fetched_at, '%Y-%m-%dT%H:%M:%SZ') AS fetched_at,
    d.text AS document_text,
    d.error AS document_error
  FROM ads a
  LEFT JOIN ad_occupations o ON o.ad_id = a.id
  LEFT JOIN ad_documents d ON d.ad_id = a.id
  WHERE a.id = $id
`;

const EVENT_QUERY = `
  SELECT event, strftime(snapshot_date, '%Y-%m-%d') AS snapshot
  FROM ad_events
  WHERE id = $id
  ORDER BY snapshot_date DESC, event DESC
  LIMIT 1
`;

const REQUIREMENTS_QUERY = `
  SELECT
    requirements_stated,
    entry_level,
    entry_level_confidence,
    experience_required,
    experience_min_years,
    experience_max_years,
    education_level,
    education_required,
    license_required,
    license_codes,
    languages,
    certifications,
    required_items,
    preferred_items,
    evidence,
    method,
    confidence,
    flags,
    strftime(extracted_at, '%Y-%m-%dT%H:%M:%SZ') AS extracted_at
  FROM ad_requirements
  WHERE ad_id = $id
`;

const SKILLS_QUERY = `
  SELECT
    skill_id,
    skill_label,
    status,
    confidence,
    source,
    evidence,
    strftime(extracted_at, '%Y-%m-%dT%H:%M:%SZ') AS extracted_at
  FROM ad_skills
  WHERE ad_id = $id
  ORDER BY
    CASE status
      WHEN 'required' THEN 1
      WHEN 'preferred' THEN 2
      ELSE 3
    END,
    skill_label
`;

interface RequirementsPayload {
  requirements_stated: boolean;
  entry_level: boolean;
  entry_level_confidence: number;
  experience: {
    required: boolean | null;
    min_years: number | null;
    max_years: number | null;
  };
  education: {
    level: string | null;
    required: boolean | null;
  };
  license: {
    required: boolean | null;
    codes: string[];
    certifications: string[];
  };
  languages: unknown[];
  required_items: unknown[];
  preferred_items: unknown[];
  evidence: unknown[];
  method: string;
  confidence: number | null;
  flags: string[];
  extracted_at: string | null;
}

interface SkillPayload {
  skill_id: string;
  label: string;
  status: string;
  confidence: number;
  source: string;
  evidence: unknown;
  extracted_at: string | null;
}

function textValue(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function listValue(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    return value;
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    Array.isArray((value as { items?: unknown }).items)
  ) {
    return (value as { items: unknown[] }).items;
  }
  return [];
}

function stringList(value: unknown): string[] {
  return listValue(value).map(String);
}

function optionalBoolean(value: unknown): boolean | null {
  return value === null || value === undefined ? null : value === true;
}

function optionalNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') {
    return value ?? null;
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function timestamp(value: unknown): string | null {
  const text = textValue(value);
  if (text === null) {
    return null;
  }
  return `${text.slice(0, 10)} ${text.slice(11, 16)} UTC`;
}

function date(value: unknown): string | null {
  const text = textValue(value);
  return text === null ? null : text.slice(0, 10);
}

async function loadAd(
  connection: Db['connection'],
  id: string,
): Promise<Record<string, unknown> | null> {
  const reader = await connection.runAndReadAll(AD_QUERY, { id });
  const row = reader.getRowObjectsJS()[0];
  return row === undefined ? null : (row as Record<string, unknown>);
}

async function loadRequirements(
  connection: Db['connection'],
  id: string,
): Promise<RequirementsPayload | null> {
  const reader = await connection.runAndReadAll(REQUIREMENTS_QUERY, { id });
  const row = reader.getRowObjectsJS()[0] as Record<string, unknown> | undefined;
  if (row === undefined) {
    return null;
  }
  return {
    requirements_stated: row.requirements_stated === true,
    entry_level: row.entry_level === true,
    entry_level_confidence: Number(row.entry_level_confidence ?? 0),
    experience: {
      required: optionalBoolean(row.experience_required),
      min_years: optionalNumber(row.experience_min_years),
      max_years: optionalNumber(row.experience_max_years),
    },
    education: {
      level: textValue(row.education_level),
      required: optionalBoolean(row.education_required),
    },
    license: {
      required: optionalBoolean(row.license_required),
      codes: stringList(row.license_codes),
      certifications: stringList(row.certifications),
    },
    languages: listValue(parseJson(row.languages)),
    required_items: listValue(parseJson(row.required_items)),
    preferred_items: listValue(parseJson(row.preferred_items)),
    evidence: listValue(parseJson(row.evidence)),
    method: textValue(row.method) ?? 'unknown',
    confidence: optionalNumber(row.confidence),
    flags: stringList(row.flags),
    extracted_at: textValue(row.extracted_at),
  };
}

async function loadSkills(
  connection: Db['connection'],
  id: string,
): Promise<SkillPayload[]> {
  const reader = await connection.runAndReadAll(SKILLS_QUERY, { id });
  return reader.getRowObjectsJS().map((row) => {
    const skill = row as Record<string, unknown>;
    return {
      skill_id: textValue(skill.skill_id) ?? '',
      label: textValue(skill.skill_label) ?? '',
      status: textValue(skill.status) ?? 'mentioned',
      confidence: Number(skill.confidence ?? 0),
      source: textValue(skill.source) ?? 'lexicon',
      evidence: parseJson(skill.evidence),
      extracted_at: textValue(skill.extracted_at),
    };
  });
}

async function loadLastEvent(
  connection: Db['connection'],
  id: string,
): Promise<LastEvent | null> {
  const reader = await connection.runAndReadAll(EVENT_QUERY, { id });
  const row = reader.getRows()[0];
  if (row === undefined) {
    return null;
  }
  return { event: String(row[0]), snapshot: String(row[1]) };
}

function occupationPayload(row: Record<string, unknown>): Record<string, unknown> | null {
  const method = textValue(row.method);
  if (method === null) {
    return null;
  }
  return {
    source_concept_id: textValue(row.source_concept_id),
    concept_id: textValue(row.concept_id),
    occupation_name: textValue(row.occupation_name),
    ssyk_lvl4: textValue(row.occupation_ssyk),
    ssyk_label: textValue(row.ssyk_label),
    isco_lvl4: textValue(row.isco_lvl4),
    isco_label: textValue(row.isco_label),
    occupation_field: textValue(row.occupation_field),
    method,
    confidence: row.confidence === null || row.confidence === undefined
      ? null
      : Number(row.confidence),
    flags: Array.isArray(row.flags) ? row.flags.map(String) : [],
    assigned_at: textValue(row.assigned_at),
  };
}

function documentPayload(row: Record<string, unknown>): Record<string, unknown> | null {
  const docKey = textValue(row.doc_key);
  if (docKey === null) {
    return null;
  }
  return {
    doc_key: docKey,
    kind: textValue(row.document_kind),
    target_url: textValue(row.target_url),
    source_url: textValue(row.source_url),
    status: textValue(row.document_status),
    http_status: row.http_status === null || row.http_status === undefined
      ? null
      : Number(row.http_status),
    lang: textValue(row.document_lang),
    headline: textValue(row.document_headline),
    employer_name: textValue(row.document_employer_name),
    application_url: normalizeHttpUrl(textValue(row.application_url)),
    content_hash: textValue(row.document_content_hash),
    fetched_at: textValue(row.fetched_at),
    text: textValue(row.document_text),
    error: textValue(row.document_error),
  };
}

function payload(
  row: Record<string, unknown>,
  requirements: RequirementsPayload | null,
  skills: SkillPayload[],
): Record<string, unknown> {
  return {
    found: true,
    ad: {
      id: textValue(row.id),
      headline: textValue(row.headline),
      employer_name: textValue(row.employer_name),
      employer_url: textValue(row.employer_url),
      url: textValue(row.url),
      identifier: textValue(row.identifier),
      employment_type: textValue(row.employment_type),
      date_posted: textValue(row.date_posted),
      valid_through: textValue(row.valid_through),
      application_deadline: textValue(row.application_deadline),
      published_at: textValue(row.published_at),
      first_seen: textValue(row.first_seen),
      detected_language: textValue(row.detected_language),
      is_valid: row.is_valid === true,
      ssyk_lvl4: textValue(row.ssyk_lvl4),
      occupation: parseJson(row.occupation),
      source_concept_id: textValue(row.source_concept_id),
      source_name: textValue(row.source_name),
      brief_description: textValue(row.brief_description),
      source_links: row.source_links ?? [],
      workplace_addresses: row.workplace_addresses ?? [],
      text_enrichments_results: parseJson(row.text_enrichments_results),
      canonical_hash: textValue(row.canonical_hash),
      text_hash: textValue(row.text_hash),
      resolution_hash: textValue(row.resolution_hash),
      first_seen_snapshot: textValue(row.first_seen_snapshot),
      last_seen_snapshot: textValue(row.last_seen_snapshot),
    },
    occupation: occupationPayload(row),
    document: documentPayload(row),
    requirements,
    skills,
  };
}

function label(name: string, value: string): string {
  return `${name.padEnd(LABEL_WIDTH)}${value}`;
}

function location(row: Record<string, unknown>): string {
  const addresses = Array.isArray(row.workplace_addresses)
    ? (row.workplace_addresses as Array<Record<string, unknown>>)
    : [];
  const parts = addresses
    .map((address) => {
      const municipality = textValue(address.municipality);
      const region = textValue(address.region);
      return [municipality, region].filter((part) => part !== null).join(' · ');
    })
    .filter((part) => part !== '');
  return parts.length === 0 ? 'Plats saknas' : parts.join(' · ');
}

function renderExperience(experience: RequirementsPayload['experience']): string {
  if (experience.required === null) {
    return 'none stated';
  }
  if (!experience.required) {
    return 'no';
  }
  if (experience.min_years === null) {
    return 'yes';
  }
  if (
    experience.max_years !== null &&
    experience.max_years !== experience.min_years
  ) {
    return `yes · ${experience.min_years}-${experience.max_years} years`;
  }
  return `yes · ${experience.min_years} years`;
}

function renderEducation(education: RequirementsPayload['education']): string {
  if (education.level === null) {
    if (education.required === false) {
      return 'none required';
    }
    return 'none stated';
  }
  if (education.level === 'none') {
    return 'none required';
  }
  const status =
    education.required === true
      ? 'required'
      : education.required === false
        ? 'preferred'
        : 'stated';
  return `${education.level} · ${status}`;
}

function renderLicense(license: RequirementsPayload['license']): string {
  const extras = [...license.codes, ...license.certifications];
  if (license.required === null) {
    return extras.length === 0 ? 'none stated' : `mentioned · ${extras.join(', ')}`;
  }
  if (!license.required) {
    return extras.length === 0 ? 'no' : `preferred · ${extras.join(', ')}`;
  }
  return extras.length === 0 ? 'yes' : `yes · ${extras.join(', ')}`;
}

function renderItems(value: unknown[]): string {
  return value
    .map((item) => {
      if (item === null || typeof item !== 'object') {
        return null;
      }
      const record = item as Record<string, unknown>;
      const category = textValue(record.category);
      const itemValue = textValue(record.value);
      if (category === null || itemValue === null) {
        return null;
      }
      return `${category}: ${itemValue}`;
    })
    .filter((part): part is string => part !== null)
    .join(', ');
}

function renderLanguages(value: unknown[]): string {
  const parts = value
    .map((item) => {
      if (item === null || typeof item !== 'object') {
        return null;
      }
      const record = item as Record<string, unknown>;
      const language = textValue(record.language);
      const level = textValue(record.level);
      if (language === null) {
        return null;
      }
      const suffix =
        record.required === false
          ? ' (preferred)'
          : level === null || level === 'unspecified'
            ? ''
            : ` (${level})`;
      return `${language}${suffix}`;
    })
    .filter((part): part is string => part !== null);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

function appendRequirements(
  lines: string[],
  requirements: RequirementsPayload | null,
): void {
  lines.push('');
  lines.push('requirements');
  if (requirements === null) {
    lines.push('  not extracted');
    return;
  }
  const sub = (name: string, value: string): string =>
    `  ${name.padEnd(16)}${value}`;
  lines.push(
    sub(
      'entry level',
      `${requirements.entry_level ? 'yes' : 'no'} (${requirements.entry_level_confidence.toFixed(2)})`,
    ),
  );
  lines.push(sub('experience', renderExperience(requirements.experience)));
  lines.push(sub('education', renderEducation(requirements.education)));
  lines.push(sub('license', renderLicense(requirements.license)));
  lines.push(sub('languages', renderLanguages(requirements.languages)));

  const requiredItems = renderItems(requirements.required_items);
  if (requiredItems !== '') {
    lines.push(sub('required items', requiredItems));
  }
  const preferredItems = renderItems(requirements.preferred_items);
  if (preferredItems !== '') {
    lines.push(sub('preferred items', preferredItems));
  }

  if (requirements.evidence.length > 0) {
    lines.push('  evidence');
    for (const item of requirements.evidence.slice(0, 5)) {
      if (item === null || typeof item !== 'object') {
        continue;
      }
      const record = item as Record<string, unknown>;
      const section = textValue(record.section);
      const category = textValue(record.category) ?? 'evidence';
      const text = textValue(record.text) ?? '';
      lines.push(
        `    - [${category}] ${JSON.stringify(text)}${section === null ? '' : ` (${section})`}`,
      );
    }
    if (requirements.evidence.length > 5) {
      lines.push(`    ... ${requirements.evidence.length - 5} more`);
    }
  }
  if (requirements.flags.length > 0) {
    lines.push(sub('flags', requirements.flags.join(', ')));
  }
}

function appendSkills(lines: string[], skills: SkillPayload[]): void {
  lines.push('');
  lines.push('skills');
  if (skills.length === 0) {
    lines.push('  none');
    return;
  }
  for (const status of ['required', 'preferred', 'mentioned']) {
    const labels = skills
      .filter((skill) => skill.status === status)
      .map((skill) => skill.label);
    if (labels.length > 0) {
      lines.push(`  ${status.padEnd(12)}${labels.join(', ')}`);
    }
  }
}

function renderText(
  row: Record<string, unknown>,
  requirements: RequirementsPayload | null,
  skills: SkillPayload[],
): string {
  const data = payload(row, requirements, skills) as {
    ad: Record<string, unknown>;
    occupation: Record<string, unknown> | null;
    document: Record<string, unknown> | null;
  };
  const lines: string[] = [];
  lines.push(label('id', String(data.ad.id)));
  lines.push(label('headline', textValue(data.ad.headline) ?? '(ingen rubrik)'));
  lines.push(label('employer', textValue(data.ad.employer_name) ?? 'Okänd arbetsgivare'));
  lines.push(label('location', location(row)));

  const posted = date(data.ad.date_posted);
  if (posted !== null) {
    const valid = date(data.ad.valid_through);
    lines.push(label('posted', valid === null ? posted : `${posted} · valid through ${valid}`));
  }
  const deadline = date(data.ad.application_deadline);
  if (deadline !== null) {
    lines.push(label('deadline', deadline));
  }
  if (data.ad.employment_type !== null) {
    lines.push(label('type', String(data.ad.employment_type)));
  }
  const language = textValue(data.ad.detected_language) ?? '—';
  lines.push(label('language', `${language} · ${data.ad.is_valid === true ? 'valid' : 'invalid'}`));
  const urlLinks = displayLinks(
    textValue(data.ad.url),
    textValue(data.document?.application_url),
  );
  if (urlLinks.apply !== null) {
    lines.push(label('apply', urlLinks.apply));
  }
  if (urlLinks.ad !== null) {
    lines.push(label('ad', urlLinks.ad));
  }
  if (data.ad.employer_url !== null) {
    lines.push(label('employer url', String(data.ad.employer_url)));
  }
  const firstSeen = textValue(data.ad.first_seen_snapshot);
  const lastSeen = textValue(data.ad.last_seen_snapshot);
  if (firstSeen !== null || lastSeen !== null) {
    lines.push(label('seen', `first ${firstSeen ?? '—'} · last ${lastSeen ?? '—'}`));
  }

  if (data.occupation === null) {
    lines.push(label('occupation', 'unresolved'));
  } else {
    const ssyk = [textValue(data.occupation.ssyk_lvl4), textValue(data.occupation.ssyk_label)]
      .filter((part) => part !== null)
      .join(' ');
    const isco = [textValue(data.occupation.isco_lvl4), textValue(data.occupation.isco_label)]
      .filter((part) => part !== null)
      .join(' ');
    const parts = [
      textValue(data.occupation.occupation_name) ?? '(okänd)',
      ssyk === '' ? null : `SSYK ${ssyk}`,
      isco === '' ? null : `ISCO ${isco}`,
      textValue(data.occupation.occupation_field),
    ].filter((part) => part !== null);
    lines.push(label('occupation', parts.join(' · ')));

    const confidence = data.occupation.confidence;
    lines.push(
      label(
        'method',
        `${data.occupation.method}${confidence === null ? '' : ` · confidence ${Number(confidence).toFixed(2)}`}`,
      ),
    );
    const flags = data.occupation.flags as string[];
    lines.push(label('flags', flags.length === 0 ? 'none' : flags.join(', ')));
    const sourceId = textValue(data.occupation.source_concept_id);
    const sourceName = textValue(data.ad.source_name);
    lines.push(
      label(
        'source',
        sourceId === null
          ? '—'
          : `${sourceId}${sourceName === null ? '' : ` (${sourceName})`}`,
      ),
    );
  }

  appendRequirements(lines, requirements);
  appendSkills(lines, skills);
  lines.push('');

  if (data.document === null) {
    lines.push(label('document', 'missing'));
  } else {
    const details = [
      textValue(data.document.status) ?? 'unknown',
      textValue(data.document.kind),
      data.document.fetched_at === null
        ? null
        : `fetched ${timestamp(data.document.fetched_at)}`,
      textValue(data.document.error),
    ].filter((part) => part !== null);
    lines.push(label('document', details.join(' · ')));
    const sourceUrl = textValue(data.document.source_url) ?? textValue(data.document.target_url);
    if (sourceUrl !== null) {
      lines.push(label('document url', sourceUrl));
    }
  }

  if (data.ad.brief_description !== null) {
    lines.push('');
    lines.push('brief');
    lines.push(String(data.ad.brief_description));
  }

  const links = Array.isArray(data.ad.source_links)
    ? (data.ad.source_links as Array<Record<string, unknown>>)
    : [];
  lines.push('');
  lines.push('source links');
  if (links.length === 0) {
    lines.push('  none');
  } else {
    for (const link of links) {
      const name = textValue(link.displayName) ?? textValue(link.displayname) ?? 'link';
      lines.push(`  - ${name}: ${textValue(link.link) ?? ''}`);
    }
  }

  const addresses = Array.isArray(data.ad.workplace_addresses)
    ? (data.ad.workplace_addresses as Array<Record<string, unknown>>)
    : [];
  lines.push('');
  lines.push('addresses');
  if (addresses.length === 0) {
    lines.push('  none');
  } else {
    for (const address of addresses) {
      const parts = [
        textValue(address.municipality),
        textValue(address.region),
        textValue(address.country),
      ].filter((part) => part !== null);
      lines.push(`  - ${parts.join(', ')}`);
    }
  }

  lines.push('');
  lines.push('text');
  lines.push(textValue(data.document?.text) ?? '(no document text)');
  return lines.join('\n');
}

function notFound(args: ShowArgs, id: string, event: LastEvent | null): number {
  if (args.json) {
    console.log(
      JSON.stringify(
        { found: false, id, last_event: event },
        null,
        2,
      ),
    );
    return 1;
  }
  if (event !== null && event.event === 'deleted') {
    log.error(`ad ${id} was deleted from the current snapshot on ${event.snapshot}; content is not retained`);
  } else {
    log.error(`ad not found: ${id}`);
  }
  return 1;
}

function parseShowArgs(argv: string[]): ShowArgs {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new ShowUsageError(error instanceof Error ? error.message : String(error));
  }
  if (parsed.values.help === true) {
    return { id: '', json: parsed.values.json === true, help: true };
  }
  if (parsed.positionals.length !== 1) {
    throw new ShowUsageError('expected exactly one ad id');
  }
  const id = parsed.positionals[0].trim();
  if (id === '') {
    throw new ShowUsageError('ad id is empty');
  }
  return { id, json: parsed.values.json === true, help: false };
}

export function showUsage(): string {
  return `Usage: node src/cli.ts show <ad-id> [options]

Print the full record for one ad: source metadata, occupation assignment,
requirements, skills, document status and extracted full text.

Options:
  --json       machine-readable output
  -h, --help   show this help`;
}

export async function runShow(
  argv: string[],
  deps: ShowDeps = { dbPath: DB_PATH },
): Promise<number> {
  let args: ShowArgs;
  try {
    args = parseShowArgs(argv);
  } catch (error) {
    if (error instanceof ShowUsageError) {
      log.error(error.message);
      console.error(showUsage());
      return 2;
    }
    log.error(error instanceof Error ? error.message : String(error));
    return 1;
  }

  if (args.help) {
    console.log(showUsage());
    return 0;
  }

  if (!existsSync(deps.dbPath)) {
    log.error(`database not found: ${deps.dbPath}`);
    return 1;
  }

  let db: Db;
  try {
    db = await openDb({ path: deps.dbPath, readOnly: true });
  } catch (error) {
    log.error(
      `could not open ${deps.dbPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }

  try {
    const row = await loadAd(db.connection, args.id);
    if (row === null) {
      const event = await loadLastEvent(db.connection, args.id);
      return notFound(args, args.id, event);
    }
    const requirements = await loadRequirements(db.connection, args.id);
    const skills = await loadSkills(db.connection, args.id);
    if (args.json) {
      console.log(JSON.stringify(payload(row, requirements, skills), null, 2));
    } else {
      console.log(renderText(row, requirements, skills));
    }
    return 0;
  } catch (error) {
    log.error(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    db.close();
  }
}
