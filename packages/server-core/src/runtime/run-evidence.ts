import { existsSync, readFileSync } from 'node:fs';
import { hash, RetrievalSchema, type AgentState, type RetrievalResult } from '@cwatch/core/types';
import type { RunClaim, RunClaimEvidence } from '@cwatch/core/types/runs';
import type { Evidence } from '@cwatch/shared/intelligence/evidence';
import type { FileStore } from '@cwatch/shared/sessions/storage';

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function normalizeUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
    parsed.hash = '';
    return parsed.href;
  } catch {
    return undefined;
  }
}

export function verifySnapshotFile(store: FileStore, rawPath?: string, snapshotHash?: string): boolean | undefined {
  if (!rawPath || !snapshotHash) return undefined;
  try {
    const full = store.path(rawPath);
    return existsSync(full) && hash(readFileSync(full, 'utf8')) === snapshotHash;
  } catch {
    return false;
  }
}

function inferSourceSlug(toolName: string): string {
  if (toolName === 'web_search' || toolName === 'web_fetch') return 'web';
  const mcp = /^mcp__([^_][^_]*(?:_[^_]+)*)__/.exec(toolName);
  if (mcp) return mcp[1];
  const session = /^session__([^_][^_]*(?:_[^_]+)*)__/.exec(toolName);
  if (session) return session[1];
  if (toolName.includes('browser')) return 'browser';
  return 'web';
}

function extractCitedUrls(markdown?: string): Map<string, string> {
  const cited = new Map<string, string>();
  if (!markdown) return cited;

  for (const match of markdown.matchAll(/\[([^\]\n]{1,180})\]\((https?:\/\/[^\s)]+)\)/g)) {
    const label = match[1].replace(/\s+/g, ' ').trim();
    const url = normalizeUrl(match[2].replace(/[.,;!?]+$/, ''));
    if (url && !cited.has(url)) cited.set(url, label);
  }

  for (const match of markdown.matchAll(/https?:\/\/[^\s<>"')\]`]+/g)) {
    const url = normalizeUrl(match[0].replace(/[.,;!?]+$/, ''));
    if (url && !cited.has(url)) cited.set(url, '');
  }

  return cited;
}

function stripMarkdownInline(text: string): string {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function resolvePageTitle(
  pageTitle: string,
  pageText: string,
  citedLabel: string | undefined,
  searchTitle: string | undefined,
  url: string,
): string {
  const cleanedPageTitle = pageTitle.trim();
  if (cleanedPageTitle && cleanedPageTitle !== url) return cleanedPageTitle.slice(0, 200);

  const cleanedCited = citedLabel?.trim();
  if (cleanedCited && cleanedCited !== url && !/^https?:\/\//i.test(cleanedCited)) {
    return cleanedCited.slice(0, 200);
  }

  const cleanedSearch = searchTitle?.trim();
  if (cleanedSearch && cleanedSearch !== url) return cleanedSearch.slice(0, 200);

  const headingMatch = /^#{1,2}\s+(.+)$/m.exec(pageText);
  if (headingMatch) {
    const heading = stripMarkdownInline(headingMatch[1]);
    if (heading) return heading.slice(0, 200);
  }

  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/$/, '');
    return path ? `${parsed.hostname}${path}`.slice(0, 200) : parsed.hostname;
  } catch {
    return url.slice(0, 200);
  }
}

function isNavNoiseLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^[*+-]\s*\[[^\]]*\]\([^)]*\)\s*$/.test(trimmed)) return true;
  if (/^\[[^\]]*\]\([^)]*\)(?:\s*\[[^\]]*\]\([^)]*\))*$/.test(trimmed)) return true;
  if (/^(?:!\[[^\]]*\]\([^)]*\)\s*)+$/.test(trimmed)) return true;
  if (/^[-*_=\s]{3,}$/.test(trimmed)) return true;
  if (/^(?:本页目录|复制\s*Markdown|跳转到主要内容|skip to main content)/i.test(trimmed)) return true;
  return false;
}

function extractPageExcerpt(pageText: string, searchSnippet?: string): string | undefined {
  const h1Index = pageText.search(/^#\s+\S/m);
  const body = h1Index >= 0 ? pageText.slice(h1Index) : pageText;
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const picked: string[] = [];
  let totalLen = 0;

  for (const rawLine of lines) {
    if (isNavNoiseLine(rawLine)) continue;
    const cleaned = stripMarkdownInline(rawLine.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, ''));
    if (!cleaned || cleaned.length < 6) continue;
    if (/^\|[\s:|-]+\|$/.test(rawLine.trim())) continue;
    picked.push(cleaned);
    totalLen += cleaned.length + 1;
    if (totalLen >= 260) break;
  }

  const combined = picked.join(' ').replace(/\s+/g, ' ').trim();
  if (combined.length >= 20) {
    return combined.length > 280 ? combined.slice(0, 279).trimEnd() + '…' : combined;
  }

  const fallbackSnippet = searchSnippet?.replace(/\s+/g, ' ').trim();
  if (fallbackSnippet) {
    return fallbackSnippet.length > 280 ? fallbackSnippet.slice(0, 279).trimEnd() + '…' : fallbackSnippet;
  }

  const fallbackText = stripMarkdownInline(pageText).slice(0, 280).trim();
  return fallbackText || undefined;
}

export function evidenceToCard(store: FileStore, item: Evidence): RunClaimEvidence {
  const domain = item.signal.entity.domain ?? safeHostname(item.signal.url);
  const verified = verifySnapshotFile(store, item.rawPath, item.snapshotHash);
  return {
    source: item.signal.sourceSlug,
    url: item.signal.url,
    title: item.signal.content.title,
    publishedAt: item.signal.published_at,
    provenance: item.provenance,
    retrievedAt: item.signal.retrieved_at,
    excerpt: item.excerpt ?? item.signal.content.value,
    ...(domain ? { domain } : {}),
    snapshotHash: item.snapshotHash,
    ...(verified !== undefined ? { snapshotVerified: verified } : {}),
    attribution: item.attribution,
    timeStatus: item.timeStatus,
  };
}

const MAX_FALLBACK_SEARCH_HITS = 6;

interface ObservedRetrieval {
  toolName: string;
  sourceSlug: string;
  retrieval: RetrievalResult;
}

interface SearchHitEntry {
  hit: NonNullable<RetrievalResult['searchResults']>[number];
  obs: ObservedRetrieval;
}

interface EvidenceCollectorContext {
  store: FileStore;
  claimEvidenceKeys: Set<string>;
  coveredUrls: Set<string>;
  results: RunClaimEvidence[];
}

function indexObservedRetrievals(observations: AgentState['observations']): {
  retrievals: ObservedRetrieval[];
  searchHitByUrl: Map<string, SearchHitEntry>;
} {
  const retrievals: ObservedRetrieval[] = [];
  const searchHitByUrl = new Map<string, SearchHitEntry>();

  for (const observation of observations) {
    const parsed = RetrievalSchema.safeParse(observation.result);
    if (!parsed.success || parsed.data.status !== 'success_with_data') continue;
    const obs: ObservedRetrieval = {
      toolName: observation.name,
      sourceSlug: inferSourceSlug(observation.name),
      retrieval: parsed.data,
    };
    retrievals.push(obs);
    for (const hit of parsed.data.searchResults ?? []) {
      const norm = normalizeUrl(hit.url);
      if (norm && !searchHitByUrl.has(norm)) searchHitByUrl.set(norm, { hit, obs });
    }
  }

  return { retrievals, searchHitByUrl };
}

function collectStoredInvestigationEvidence(ctx: EvidenceCollectorContext): void {
  const storedEvidence = ctx.store.read<Evidence[]>('evidence/index.json', []);
  const seenStored = new Set<string>();
  for (const item of storedEvidence) {
    const normUrl = normalizeUrl(item.signal.url) ?? item.signal.url;
    const excerpt = item.excerpt ?? item.signal.content.value;
    const dedupeKey = `${normUrl}|${item.snapshotHash}|${item.signal.content.title}|${excerpt}`;
    if (ctx.claimEvidenceKeys.has(dedupeKey) || seenStored.has(dedupeKey)) continue;
    seenStored.add(dedupeKey);
    ctx.coveredUrls.add(normUrl);
    ctx.results.push(evidenceToCard(ctx.store, item));
  }
}

function collectRetrievalSignals(ctx: EvidenceCollectorContext, retrievals: readonly ObservedRetrieval[]): void {
  for (const obs of retrievals) {
    for (const signal of obs.retrieval.signals) {
      const normUrl = normalizeUrl(signal.url) ?? signal.url;
      const dedupeKey = `${normUrl}|${obs.retrieval.snapshot?.hash ?? ''}|${signal.content.title}|${signal.content.value}`;
      if (ctx.claimEvidenceKeys.has(dedupeKey) || ctx.coveredUrls.has(normUrl)) continue;
      ctx.coveredUrls.add(normUrl);
      const domain = signal.entity.domain ?? safeHostname(signal.url);
      const verified = verifySnapshotFile(ctx.store, obs.retrieval.snapshot?.path, obs.retrieval.snapshot?.hash);
      ctx.results.push({
        source: signal.sourceSlug || obs.sourceSlug,
        url: signal.url,
        title: signal.content.title,
        publishedAt: signal.published_at,
        provenance: obs.retrieval.provenance,
        retrievedAt: signal.retrieved_at,
        excerpt: signal.content.value,
        ...(domain ? { domain } : {}),
        ...(obs.retrieval.snapshot?.hash ? { snapshotHash: obs.retrieval.snapshot.hash } : {}),
        ...(verified !== undefined ? { snapshotVerified: verified } : {}),
      });
    }
  }
}

function collectFetchedPages(
  ctx: EvidenceCollectorContext,
  retrievals: readonly ObservedRetrieval[],
  searchHitByUrl: ReadonlyMap<string, SearchHitEntry>,
  citedUrls: ReadonlyMap<string, string>,
): void {
  const fetchedByUrl = new Map<string, { page: NonNullable<RetrievalResult['pages']>[number]; obs: ObservedRetrieval }>();
  for (const obs of retrievals) {
    for (const page of obs.retrieval.pages ?? []) {
      const normUrl = normalizeUrl(page.url);
      if (!normUrl || ctx.coveredUrls.has(normUrl)) continue;
      fetchedByUrl.set(normUrl, { page, obs });
    }
  }

  const fetchedEntries = [...fetchedByUrl.entries()].sort(([urlA], [urlB]) => {
    const citedA = citedUrls.has(urlA) ? 0 : 1;
    const citedB = citedUrls.has(urlB) ? 0 : 1;
    return citedA - citedB;
  });

  for (const [normUrl, { page, obs }] of fetchedEntries) {
    ctx.coveredUrls.add(normUrl);
    const searchMatch = searchHitByUrl.get(normUrl)?.hit;
    const domain = safeHostname(page.url);
    const verified = verifySnapshotFile(ctx.store, obs.retrieval.snapshot?.path, obs.retrieval.snapshot?.hash);
    const excerpt = extractPageExcerpt(page.text, searchMatch?.snippet);
    ctx.results.push({
      source: obs.sourceSlug,
      url: page.url,
      title: resolvePageTitle(page.title, page.text, citedUrls.get(normUrl), searchMatch?.title, page.url),
      publishedAt: page.published_at ?? searchMatch?.published_at ?? null,
      provenance: obs.retrieval.provenance,
      retrievedAt: page.retrieved_at,
      ...(excerpt ? { excerpt } : {}),
      ...(domain ? { domain } : {}),
      ...(obs.retrieval.snapshot?.hash ? { snapshotHash: obs.retrieval.snapshot.hash } : {}),
      ...(verified !== undefined ? { snapshotVerified: verified } : {}),
    });
  }
}

function collectCitedAndFallbackSearchHits(
  ctx: EvidenceCollectorContext,
  searchHitByUrl: ReadonlyMap<string, SearchHitEntry>,
  citedUrls: ReadonlyMap<string, string>,
  allowUncitedFallback: boolean,
): void {
  let fallbackCount = 0;
  for (const [normUrl, { hit, obs }] of searchHitByUrl.entries()) {
    if (ctx.coveredUrls.has(normUrl)) continue;
    const isCited = citedUrls.has(normUrl);
    if (!isCited && (!allowUncitedFallback || fallbackCount >= MAX_FALLBACK_SEARCH_HITS)) continue;
    ctx.coveredUrls.add(normUrl);
    if (!isCited) fallbackCount++;
    const domain = safeHostname(hit.url);
    const verified = verifySnapshotFile(ctx.store, obs.retrieval.snapshot?.path, obs.retrieval.snapshot?.hash);
    const snippet = hit.snippet.replace(/\s+/g, ' ').trim();
    const excerpt = snippet ? (snippet.length > 280 ? snippet.slice(0, 279).trimEnd() + '…' : snippet) : undefined;
    ctx.results.push({
      source: obs.sourceSlug,
      url: hit.url,
      title: hit.title.trim() || domain || hit.url,
      publishedAt: hit.published_at ?? null,
      provenance: obs.retrieval.provenance,
      retrievedAt: hit.retrieved_at,
      ...(excerpt ? { excerpt } : {}),
      ...(domain ? { domain } : {}),
      ...(obs.retrieval.snapshot?.hash ? { snapshotHash: obs.retrieval.snapshot.hash } : {}),
      ...(verified !== undefined ? { snapshotVerified: verified } : {}),
    });
  }
}

export function collectSupplementalRunEvidence(
  store: FileStore,
  traceRunId: string | undefined,
  claims: readonly RunClaim[],
  options: { reportText?: string; isInvestigation: boolean },
): RunClaimEvidence[] {
  const ctx: EvidenceCollectorContext = {
    store,
    claimEvidenceKeys: new Set<string>(),
    coveredUrls: new Set<string>(),
    results: [],
  };

  for (const claim of claims) {
    for (const ev of claim.evidence) {
      const normUrl = normalizeUrl(ev.url) ?? ev.url;
      ctx.coveredUrls.add(normUrl);
      ctx.claimEvidenceKeys.add(`${normUrl}|${ev.snapshotHash ?? ''}|${ev.title}|${ev.excerpt ?? ''}`);
    }
  }

  if (options.isInvestigation) collectStoredInvestigationEvidence(ctx);
  if (!traceRunId) return ctx.results;

  const agentState = store.read<AgentState | null>('states/' + traceRunId + '.json', null);
  if (!agentState?.observations?.length) return ctx.results;

  const citedUrls = extractCitedUrls(options.reportText);
  const { retrievals, searchHitByUrl } = indexObservedRetrievals(agentState.observations);

  collectRetrievalSignals(ctx, retrievals);
  collectFetchedPages(ctx, retrievals, searchHitByUrl, citedUrls);
  collectCitedAndFallbackSearchHits(
    ctx,
    searchHitByUrl,
    citedUrls,
    !options.isInvestigation && claims.length === 0 && ctx.results.length === 0,
  );

  return ctx.results;
}
