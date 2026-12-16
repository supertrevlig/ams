import { normalizeHttpUrl } from '../../url.ts';
import { MIN_TEXT } from './text.ts';

export const DEFAULT_API_BASE = 'https://jobsearch.api.jobtechdev.se';

const DEFAULT_ATTEMPTS = 3;
const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_BACKOFF_MS = 1_000;
const USER_AGENT = 'ams-pipeline/0.1';
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

export type FetchStatus = 'ok' | 'removed' | 'empty' | 'http_error' | 'parse_error';

export interface FetchAdResult {
  platsbankenId: string;
  status: FetchStatus;
  httpStatus: number | null;
  text: string | null;
  textHtml: string | null;
  lang: string | null;
  headline: string | null;
  employerName: string | null;
  applicationUrl: string | null;
  documentJson: unknown;
  bytes: number | null;
  durationMs: number;
  error: string | null;
}

export interface ApiClient {
  fetchAd(platsbankenId: string): Promise<FetchAdResult>;
}

export interface ApiClientOptions {
  baseUrl?: string;
  attempts?: number;
  timeoutMs?: number;
  backoffMs?: number;
  fetchImpl?: typeof fetch;
}

export function adUrl(baseUrl: string, platsbankenId: string): string {
  return `${baseUrl}/ad/${encodeURIComponent(platsbankenId)}`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(
  platsbankenId: string,
  status: FetchStatus,
  httpStatus: number | null,
  durationMs: number,
  error: string,
): FetchAdResult {
  return {
    platsbankenId,
    status,
    httpStatus,
    text: null,
    textHtml: null,
    lang: null,
    headline: null,
    employerName: null,
    applicationUrl: null,
    documentJson: null,
    bytes: null,
    durationMs,
    error,
  };
}

function parseSuccess(platsbankenId: string, body: string, durationMs: number): FetchAdResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    return failure(platsbankenId, 'parse_error', 200, durationMs, message(error));
  }
  const object = asRecord(parsed);
  if (object === null) {
    return failure(platsbankenId, 'parse_error', 200, durationMs, 'response is not an object');
  }

  const description = asRecord(object.description);
  const text = asString(description?.text);
  const removed = object.removed === true;
  const status: FetchStatus = removed ? 'removed' : text === null || text.length < MIN_TEXT ? 'empty' : 'ok';

  return {
    platsbankenId,
    status,
    httpStatus: 200,
    text: status === 'ok' ? text : null,
    textHtml: status === 'ok' ? asString(description?.text_formatted) : null,
    lang: null,
    headline: asString(object.headline),
    employerName: asString(asRecord(object.employer)?.name),
    applicationUrl: normalizeHttpUrl(
      asString(asRecord(object.application_details)?.url) ?? asString(object.webpage_url),
    ),
    documentJson: parsed,
    bytes: Buffer.byteLength(body),
    durationMs,
    error: status === 'empty' ? `extracted ${text?.length ?? 0} chars` : null,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = options.baseUrl ?? DEFAULT_API_BASE;
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const fetchImpl = options.fetchImpl ?? fetch;

  async function fetchAd(platsbankenId: string): Promise<FetchAdResult> {
    const startedAt = Date.now();
    let httpStatus: number | null = null;
    let lastError = 'request failed';

    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const response = await fetchImpl(adUrl(baseUrl, platsbankenId), {
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        httpStatus = response.status;
        const body = await response.text();
        if (response.status === 200) {
          return parseSuccess(platsbankenId, body, Date.now() - startedAt);
        }
        if (response.status === 404) {
          return failure(platsbankenId, 'removed', 404, Date.now() - startedAt, 'HTTP 404');
        }
        if (!RETRYABLE_STATUS.has(response.status)) {
          return failure(
            platsbankenId,
            'http_error',
            response.status,
            Date.now() - startedAt,
            `HTTP ${response.status}`,
          );
        }
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = message(error);
      }
      if (attempt + 1 < attempts) {
        const factor = (attempt + 1) * (attempt + 1);
        await sleep(backoffMs * factor);
      }
    }

    return failure(platsbankenId, 'http_error', httpStatus, Date.now() - startedAt, lastError);
  }

  return { fetchAd };
}

/** Runs `fn` over `items` with at most `limit` in flight, preserving order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next;
      next += 1;
      if (index >= items.length) {
        return;
      }
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}
