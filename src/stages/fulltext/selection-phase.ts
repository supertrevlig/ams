import { adUrl } from './api.ts';
import { toTimestamp, type BatchRow } from './batch.ts';
import { externalCandidates, resolveAd, toSourceLinks } from './resolve.ts';

export interface CandidateRow {
  id: string;
  url: string;
  sourceLinks: unknown;
  canonicalHash: string;
  resolutionHash: string;
  headline: string | null;
  employerName: string | null;
  targetHash: string | null;
}

export interface SelectedAd {
  adId: string;
  canonicalHash: string;
  resolutionHash: string;
  targetHash: string | null;
  origin: 'url' | 'source_link';
  headline: string | null;
  employerName: string | null;
  crawlCandidates: string[];
}

export interface CrawlAd {
  adId: string;
  canonicalHash: string;
  resolutionHash: string;
  candidates: string[];
}

export interface DocumentGroup {
  docKey: string;
  platsbankenId: string;
  targetUrl: string;
  ads: SelectedAd[];
}

// Pure selection: no network or database writes. The returned unsupported rows
// are persisted before fetching API documents, then crawled pages.
export function selectTargets(
  candidates: readonly CandidateRow[],
  apiBaseUrl: string,
  limit: number | undefined,
): {
  groups: DocumentGroup[];
  crawlQueue: CrawlAd[];
  unsupportedRows: BatchRow[];
  external: number;
  unsupported: number;
} {
  const groups: DocumentGroup[] = [];
  const byKey = new Map<string, DocumentGroup>();
  const crawlQueue: CrawlAd[] = [];
  const unsupportedRows: BatchRow[] = [];
  let external = 0;
  let unsupported = 0;

  for (const row of candidates) {
    const ad = { id: row.id, url: row.url, sourceLinks: toSourceLinks(row.sourceLinks) };
    const resolution = resolveAd(ad);
    if (resolution.kind === 'unsupported') {
      unsupported++;
      unsupportedRows.push({
        row_type: 'unsupported',
        ad_id: row.id,
        source_resolution_hash: row.resolutionHash,
        reason: resolution.reason,
        resolved_at: toTimestamp(new Date()),
      });
      continue;
    }
    if (resolution.kind === 'external') {
      external++;
      crawlQueue.push({
        adId: row.id,
        canonicalHash: row.canonicalHash,
        resolutionHash: row.resolutionHash,
        candidates: resolution.candidates,
      });
      continue;
    }
    let group = byKey.get(resolution.docKey);
    if (group === undefined) {
      if (limit !== undefined && groups.length >= limit) continue;
      group = {
        docKey: resolution.docKey,
        platsbankenId: resolution.platsbankenId,
        targetUrl: adUrl(apiBaseUrl, resolution.platsbankenId),
        ads: [],
      };
      byKey.set(resolution.docKey, group);
      groups.push(group);
    }
    group.ads.push({
      adId: row.id,
      canonicalHash: row.canonicalHash,
      resolutionHash: row.resolutionHash,
      targetHash: row.targetHash,
      origin: resolution.origin,
      headline: row.headline,
      employerName: row.employerName,
      crawlCandidates: externalCandidates(ad),
    });
  }
  return { groups, crawlQueue, unsupportedRows, external, unsupported };
}
