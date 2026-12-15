import { createHash } from 'node:crypto';

export interface SourceLink {
  displayName: string;
  link: string;
}

export interface AdToResolve {
  id: string;
  url: string;
  sourceLinks: SourceLink[] | null;
}

export type Resolution =
  | {
      kind: 'platsbanken';
      docKey: string;
      platsbankenId: string;
      origin: 'url' | 'source_link';
      originUrl: string;
    }
  | {
      kind: 'external';
      docKey: string;
      targetUrl: string;
      candidates: string[];
    }
  | {
      kind: 'unsupported';
      reason: 'no_http_url' | 'js_only';
    };

// Client-rendered boards: the ad body is not in the HTML, so crawling them
// only yields page chrome. Ads with a Platsbanken mirror never land here.
const JS_ONLY_HOSTS = ['saljpoolen.se', 'intenso.se'];

const TRACKING_PARAMS = new Set(['ps', 'ref', 'source']);

function parseHttpUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  return url;
}

/** Platsbanken ad id when the url is a Platsbanken ad page, otherwise null. */
export function platsbankenId(raw: string): string | null {
  const url = parseHttpUrl(raw);
  if (url === null) {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (host !== 'arbetsformedlingen.se' && !host.endsWith('.arbetsformedlingen.se')) {
    return null;
  }
  const match = /^\/platsbanken\/annonser\/(\d+)\/?$/.exec(url.pathname);
  return match?.[1] ?? null;
}

/**
 * Stable identity for an external page: lowercase scheme and host, no
 * fragment, no default port, tracking params removed, remaining params
 * sorted, trailing slash removed except on the root.
 */
export function canonicalUrl(raw: string): string | null {
  const url = parseHttpUrl(raw);
  if (url === null) {
    return null;
  }
  url.hash = '';
  if (
    (url.protocol === 'http:' && url.port === '80') ||
    (url.protocol === 'https:' && url.port === '443')
  ) {
    url.port = '';
  }
  const params = [...url.searchParams.entries()]
    .filter(([key]) => {
      const lower = key.toLowerCase();
      return !lower.startsWith('utm_') && !TRACKING_PARAMS.has(lower);
    })
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  url.search = '';
  for (const [key, value] of params) {
    url.searchParams.append(key, value);
  }
  if (url.pathname.length > 1) {
    url.pathname = url.pathname.replace(/\/+$/, '');
  }
  return url.toString();
}

export function urlDocKey(canonical: string): string {
  return `url:${createHash('sha1').update(canonical).digest('hex')}`;
}

function structEntries(item: unknown): Record<string, unknown> | null {
  if (item === null || typeof item !== 'object') {
    return null;
  }
  const entries = (item as { entries?: unknown }).entries;
  if (entries !== null && typeof entries === 'object') {
    return entries as Record<string, unknown>;
  }
  return item as Record<string, unknown>;
}

/**
 * Accepts a plain array, a JSON string, or the DuckDB list-of-structs value
 * and returns source links. Malformed entries are dropped.
 */
export function toSourceLinks(value: unknown): SourceLink[] {
  if (value === null || value === undefined) {
    return [];
  }
  let list: unknown[];
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      list = Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  } else if (Array.isArray(value)) {
    list = value;
  } else {
    const items = (value as { items?: unknown }).items;
    list = Array.isArray(items) ? items : [];
  }

  const links: SourceLink[] = [];
  for (const item of list) {
    const entry = structEntries(item);
    if (entry === null) {
      continue;
    }
    const link = entry.link;
    if (typeof link !== 'string' || link.length === 0) {
      continue;
    }
    links.push({
      displayName: typeof entry.displayName === 'string' ? entry.displayName : '',
      link,
    });
  }
  return links;
}

function isJsOnly(canonical: string): boolean {
  const host = new URL(canonical).hostname.toLowerCase().replace(/^www\./, '');
  return JS_ONLY_HOSTS.some((blocked) => host === blocked || host.endsWith(`.${blocked}`));
}

/**
 * Crawlable urls for an ad, in order: its own url first, then source links.
 * Platsbanken pages and client-rendered hosts are excluded; those are handled
 * by the API client or skipped.
 */
export function externalCandidates(ad: AdToResolve): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const links = [ad.url, ...(ad.sourceLinks ?? []).map((link) => link.link)];
  for (const link of links) {
    if (platsbankenId(link) !== null) {
      continue;
    }
    const canonical = canonicalUrl(link);
    if (canonical === null || isJsOnly(canonical) || seen.has(canonical)) {
      continue;
    }
    seen.add(canonical);
    candidates.push(canonical);
  }
  return candidates;
}

/**
 * Where the full text of an ad lives.
 *
 * 1. Platsbanken id in `url`.
 * 2. Platsbanken id in any `source_links` entry (mirror).
 * 3. First crawlable `url` or `source_links` entry.
 * 4. Nothing usable.
 *
 * `employer_url` is deliberately absent: it is a company landing page, not the
 * ad.
 */
export function resolveAd(ad: AdToResolve): Resolution {
  const direct = platsbankenId(ad.url);
  if (direct !== null) {
    return {
      kind: 'platsbanken',
      docKey: `pb:${direct}`,
      platsbankenId: direct,
      origin: 'url',
      originUrl: ad.url,
    };
  }

  for (const link of ad.sourceLinks ?? []) {
    const mirrored = platsbankenId(link.link);
    if (mirrored !== null) {
      return {
        kind: 'platsbanken',
        docKey: `pb:${mirrored}`,
        platsbankenId: mirrored,
        origin: 'source_link',
        originUrl: link.link,
      };
    }
  }

  const candidates = externalCandidates(ad);
  const targetUrl = candidates[0];
  if (targetUrl === undefined) {
    return {
      kind: 'unsupported',
      reason: canonicalUrl(ad.url) === null ? 'no_http_url' : 'js_only',
    };
  }

  return {
    kind: 'external',
    docKey: urlDocKey(targetUrl),
    targetUrl,
    candidates,
  };
}
