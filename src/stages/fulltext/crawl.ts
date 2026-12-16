import { normalizeHttpUrl } from '../../url.ts';
import { MIN_TEXT } from './text.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BYTES = 5_000_000;
const DEFAULT_MIN_DELAY_MS = 1_000;
const DEFAULT_USER_AGENT = 'ams-pipeline/0.1';
const MAX_REDIRECTS = 10;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export type PageStatus = 'ok' | 'blocked' | 'http_error' | 'empty' | 'parse_error';

export interface FetchPageResult {
  status: PageStatus;
  httpStatus: number | null;
  text: string | null;
  textHtml: string | null;
  lang: string | null;
  headline: string | null;
  employerName: string | null;
  applicationUrl: string | null;
  bytes: number | null;
  durationMs: number;
  error: string | null;
}

export interface RobotsStore {
  /** Cached robots.txt body, or null when missing or stale. */
  get(host: string): Promise<string | null>;
  set(host: string, body: string): Promise<void>;
}

export interface CrawlerOptions {
  robots: RobotsStore;
  timeoutMs?: number;
  attempts?: number;
  backoffMs?: number;
  maxBytes?: number;
  minDelayMs?: number;
  userAgent?: string;
  fetchImpl?: typeof fetch;
}

export interface Crawler {
  fetchPage(url: string): Promise<FetchPageResult>;
}

export interface RobotsRules {
  allow: string[];
  disallow: string[];
  crawlDelayMs: number;
}

export interface ExtractedPage {
  text: string;
  textHtml: string | null;
  lang: string | null;
  headline: string | null;
  employerName: string | null;
  applicationUrl: string | null;
}

type FetchResponse = Awaited<ReturnType<typeof fetch>>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Robots pattern matching: `*` wildcards and an optional trailing `$`. */
function robotsMatches(pattern: string, path: string): boolean {
  if (pattern === '') {
    return false;
  }
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(path);
}

export function parseRobots(body: string, userAgent: string): RobotsRules {
  interface Group {
    agents: string[];
    allow: string[];
    disallow: string[];
    crawlDelayMs: number;
  }

  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    if (line === '') {
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === 'user-agent') {
      if (current === null || !lastWasAgent) {
        current = { agents: [], allow: [], disallow: [], crawlDelayMs: 0 };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }

    lastWasAgent = false;
    if (current === null) {
      continue;
    }
    if (key === 'disallow' && value !== '') {
      current.disallow.push(value);
    } else if (key === 'allow' && value !== '') {
      current.allow.push(value);
    } else if (key === 'crawl-delay') {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds > 0) {
        current.crawlDelayMs = Math.max(current.crawlDelayMs, seconds * 1000);
      }
    }
  }

  const agent = userAgent.toLowerCase();
  const specific = groups.filter((group) =>
    group.agents.some((name) => name !== '*' && agent.includes(name)),
  );
  const wildcard = groups.filter((group) => group.agents.includes('*'));
  const chosen = specific.length > 0 ? specific : wildcard;

  const rules: RobotsRules = { allow: [], disallow: [], crawlDelayMs: 0 };
  for (const group of chosen) {
    rules.allow.push(...group.allow);
    rules.disallow.push(...group.disallow);
    rules.crawlDelayMs = Math.max(rules.crawlDelayMs, group.crawlDelayMs);
  }
  return rules;
}

/** Longest matching rule wins; a tie goes to Allow. */
export function isAllowed(rules: RobotsRules, path: string): boolean {
  let bestLength = -1;
  let allowed = true;
  for (const pattern of rules.allow) {
    if (robotsMatches(pattern, path) && pattern.length > bestLength) {
      bestLength = pattern.length;
      allowed = true;
    }
  }
  for (const pattern of rules.disallow) {
    if (robotsMatches(pattern, path) && pattern.length > bestLength) {
      bestLength = pattern.length;
      allowed = false;
    }
  }
  return allowed;
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  shy: '',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  ouml: 'ö',
  auml: 'ä',
  aring: 'å',
  Ouml: 'Ö',
  Auml: 'Ä',
  Aring: 'Å',
  eacute: 'é',
  Eacute: 'É',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  middot: '·',
  bull: '•',
  deg: '°',
  euro: '€',
  pound: '£',
  plusmn: '±',
  frac12: '½',
  times: '×',
  divide: '÷',
};

export function decodeEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, code: string) => {
    if (code.startsWith('#')) {
      const hex = code[1] === 'x' || code[1] === 'X';
      const point = Number.parseInt(hex ? code.slice(2) : code.slice(1), hex ? 16 : 10);
      if (Number.isFinite(point) && point > 0 && point <= 0x10ffff) {
        try {
          return String.fromCodePoint(point);
        } catch {
          return match;
        }
      }
      return match;
    }
    return ENTITIES[code] ?? ENTITIES[code.toLowerCase()] ?? match;
  });
}

function normalizeText(value: string): string {
  return value
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line) => line !== '')
    .join('\n');
}

export function htmlToText(html: string): string {
  const broken = html
    .replace(/<\s*(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr|section|article|blockquote|dd|dt)\s*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeEntities(broken));
}

function stripChrome(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(header|footer|nav|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
}

function findJobPosting(value: unknown, depth: number): Record<string, unknown> | null {
  if (depth > 6 || value === null || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findJobPosting(item, depth + 1);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }
  const record = value as Record<string, unknown>;
  const type = record['@type'];
  const types = Array.isArray(type) ? type : [type];
  if (types.some((entry) => typeof entry === 'string' && entry.endsWith('JobPosting'))) {
    return record;
  }
  for (const key of ['@graph', 'itemListElement', 'mainEntity']) {
    if (key in record) {
      const found = findJobPosting(record[key], depth + 1);
      if (found !== null) {
        return found;
      }
    }
  }
  return null;
}

function jsonLdPosting(html: string): Record<string, unknown> | null {
  const pattern = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(pattern)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    const found = findJobPosting(parsed, 0);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

export function extractPage(html: string): ExtractedPage {
  const lang =
    /<html\b[^>]*\blang\s*=\s*["']?([a-zA-Z-]+)/i.exec(html)?.[1]?.toLowerCase() ?? null;
  const titleRaw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const title = titleRaw === undefined ? null : normalizeText(decodeEntities(titleRaw)) || null;

  const posting = jsonLdPosting(html);
  let textHtml: string | null = null;
  let text: string | null = null;
  let headline: string | null = null;
  let employerName: string | null = null;
  let applicationUrl: string | null = null;

  if (posting !== null) {
    const description = asString(posting.description);
    if (description !== null) {
      textHtml = description;
      text = htmlToText(description);
    }
    headline = asString(posting.title);
    employerName = asString(asRecord(posting.hiringOrganization)?.name);
    applicationUrl = asString(posting.url);
  }

  const fallback = htmlToText(stripChrome(html));
  if (text === null || text.length < MIN_TEXT) {
    if (fallback.length > (text?.length ?? 0)) {
      text = fallback;
      textHtml = null;
    }
  }

  return {
    text: text ?? '',
    textHtml,
    lang,
    headline: headline ?? title,
    employerName,
    applicationUrl,
  };
}

function failure(
  status: PageStatus,
  httpStatus: number | null,
  durationMs: number,
  error: string,
): FetchPageResult {
  return {
    status,
    httpStatus,
    text: null,
    textHtml: null,
    lang: null,
    headline: null,
    employerName: null,
    applicationUrl: null,
    bytes: null,
    durationMs,
    error,
  };
}

function parseHttp(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

function charsetOf(contentType: string): string {
  return /charset\s*=\s*"?([^";]+)"?/i.exec(contentType)?.[1]?.trim().toLowerCase() ?? 'utf-8';
}

async function readBody(
  response: FetchResponse,
  maxBytes: number,
): Promise<{ text: string; bytes: number } | null> {
  const body = response.body;
  if (body === null) {
    return { text: '', bytes: 0 };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (value === undefined) {
      continue;
    }
    bytes += value.byteLength;
    if (bytes > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const buffer = Buffer.concat(chunks);
  const charset = charsetOf(response.headers.get('content-type') ?? '');
  let text: string;
  try {
    text = new TextDecoder(charset).decode(buffer);
  } catch {
    text = new TextDecoder('utf-8').decode(buffer);
  }
  return { text, bytes };
}

export function createCrawler(options: CrawlerOptions): Crawler {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const minDelayMs = options.minDelayMs ?? DEFAULT_MIN_DELAY_MS;
  const userAgent = options.userAgent ?? DEFAULT_USER_AGENT;
  const fetchImpl = options.fetchImpl ?? fetch;

  const tails = new Map<string, Promise<void>>();
  const lastFinished = new Map<string, number>();
  const robotsMemo = new Map<string, Promise<RobotsRules | null>>();

  async function onHost<T>(host: string, delayMs: number, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(host) ?? Promise.resolve();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    tails.set(
      host,
      previous.then(() => gate),
    );
    await previous;
    const wait = delayMs - (Date.now() - (lastFinished.get(host) ?? 0));
    if (wait > 0) {
      await sleep(wait);
    }
    try {
      return await task();
    } finally {
      lastFinished.set(host, Date.now());
      release();
    }
  }

  function robotsFor(host: string, origin: string): Promise<RobotsRules | null> {
    const cached = robotsMemo.get(origin);
    if (cached !== undefined) {
      return cached;
    }
    const pending = (async (): Promise<RobotsRules | null> => {
      let body = await options.robots.get(host);
      if (body === null) {
        try {
          const response = await onHost(host, minDelayMs, () =>
            fetchImpl(`${origin}/robots.txt`, {
              headers: { 'user-agent': userAgent },
              redirect: 'manual',
              signal: AbortSignal.timeout(timeoutMs),
            }),
          );
          if (response.status === 200) {
            body = await response.text();
            await options.robots.set(host, body);
          } else if (response.status >= 400 && response.status < 500) {
            body = '';
            await options.robots.set(host, '');
          } else {
            return null;
          }
        } catch {
          return null;
        }
      }
      return parseRobots(body, userAgent);
    })();
    robotsMemo.set(origin, pending);
    return pending;
  }

  async function fetchPage(url: string): Promise<FetchPageResult> {
    const startedAt = Date.now();
    let current = parseHttp(url);
    if (current === null) {
      return failure('http_error', null, Date.now() - startedAt, 'unsupported url');
    }
    let response: FetchResponse | null = null;
    let httpStatus: number | null = null;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const host = current.host.toLowerCase();
      const rules = await robotsFor(host, current.origin);
      if (rules === null) {
        return failure('blocked', httpStatus, Date.now() - startedAt, 'robots unavailable');
      }
      if (!isAllowed(rules, current.pathname + current.search)) {
        return failure('blocked', httpStatus, Date.now() - startedAt, 'robots disallow');
      }

      const delayMs = Math.max(minDelayMs, rules.crawlDelayMs);
      const requestUrl = current.href;
      let lastError = 'request failed';
      response = null;
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          const result = await onHost(host, delayMs, () =>
            fetchImpl(requestUrl, {
              headers: { 'user-agent': userAgent, accept: 'text/html,application/xhtml+xml' },
              redirect: 'manual',
              signal: AbortSignal.timeout(timeoutMs),
            }),
          );
          httpStatus = result.status;
          if (result.status === 200 || REDIRECT_STATUS.has(result.status)) {
            response = result;
            break;
          }
          if (!RETRYABLE_STATUS.has(result.status)) {
            await result.body?.cancel();
            return failure(
              'http_error',
              result.status,
              Date.now() - startedAt,
              `HTTP ${result.status}`,
            );
          }
          lastError = `HTTP ${result.status}`;
          await result.body?.cancel();
        } catch (error) {
          lastError = message(error);
        }
        if (attempt + 1 < attempts) {
          const factor = (attempt + 1) * (attempt + 1);
          await sleep(backoffMs * factor);
        }
      }

      if (response === null) {
        return failure('http_error', httpStatus, Date.now() - startedAt, lastError);
      }
      if (response.status === 200) {
        break;
      }

      const location = response.headers.get('location');
      await response.body?.cancel();
      if (location === null) {
        return failure('http_error', response.status, Date.now() - startedAt, 'redirect without location');
      }
      if (hop === MAX_REDIRECTS) {
        return failure('http_error', response.status, Date.now() - startedAt, 'too many redirects');
      }
      let next: URL | null;
      try {
        next = parseHttp(new URL(location, current).href);
      } catch {
        next = null;
      }
      current = next;
      if (current === null) {
        return failure('http_error', response.status, Date.now() - startedAt, 'unsupported redirect url');
      }
    }

    if (response === null) {
      return failure('http_error', httpStatus, Date.now() - startedAt, 'too many redirects');
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (contentType !== '' && !/text\/html|application\/xhtml\+xml/i.test(contentType)) {
      return failure(
        'http_error',
        response.status,
        Date.now() - startedAt,
        `unexpected content-type: ${contentType}`,
      );
    }

    const body = await readBody(response, maxBytes);
    if (body === null) {
      return failure('http_error', response.status, Date.now() - startedAt, 'body too large');
    }

    const page = extractPage(body.text);
    if (page.text.length < MIN_TEXT) {
      return failure(
        'empty',
        response.status,
        Date.now() - startedAt,
        `extracted ${page.text.length} chars`,
      );
    }

    return {
      status: 'ok',
      httpStatus: response.status,
      text: page.text,
      textHtml: page.textHtml,
      lang: page.lang,
      headline: page.headline,
      employerName: page.employerName,
      applicationUrl: normalizeHttpUrl(page.applicationUrl, current.href),
      bytes: body.bytes,
      durationMs: Date.now() - startedAt,
      error: null,
    };
  }

  return { fetchPage };
}
