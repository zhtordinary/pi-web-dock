import { apiPathForPeer } from "./file-api";
import type { HistoryPage, HistoryRequest } from "./session-history-types";
import { isHistoryOrderKey } from "./transcript-order";
import type { TranscriptScope } from "./session-view-cache";
export type HistoryControllerScope = TranscriptScope;
export type HistoryFetcher = (scope: TranscriptScope, request: HistoryRequest, signal: AbortSignal) => Promise<HistoryPage>;
export class HistoryTransportError extends Error {
  constructor(message: string, readonly failure: { code?: string; status?: number; kind: string; message: string; retryable: boolean }) { super(message); }
}
function failureFromResponse(status: number, body: unknown): HistoryTransportError {
  const value = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const message = typeof value.error === "string" ? value.error : `History request failed (${status})`;
  return new HistoryTransportError(message, { status, code: typeof value.code === "string" ? value.code : undefined, message, kind: status === 404 ? "not_found" : "http", retryable: status >= 500 });
}
function buildHistoryPath(scope: HistoryControllerScope, request: HistoryRequest): string {
  const params = new URLSearchParams({ mode: request.mode });
  if (scope.leafId !== undefined) params.set("leafId", scope.leafId === null ? "" : scope.leafId);
  if (request.mode === "content" && request.bulk) params.set("bulk", "1");
  // SAFETY: HistoryRequest is a discriminated JSON transport object; this read-only lookup cannot mutate or reinterpret its fields.
  const options = request as unknown as Record<string, unknown>;
  if (scope.sessionPath) params.set("sessionPath", scope.sessionPath);
  for (const name of ["turns", "from", "to", "limit", "revision", "cursor", "offset", "around", "before", "after", "q", "entryId", "surface", "path", "blockIndex"]) {
    const value = options[name];
    if (value !== undefined) params.set(name, String(value));
  }
  return apiPathForPeer(scope.peer ?? undefined, `sessions/${encodeURIComponent(scope.sessionId)}/history?${params.toString()}`);
}

type InFlightHistoryRequest = {
  controller: AbortController;
  promise: Promise<HistoryPage>;
  waiters: number;
};
const inFlightHistoryRequests = new Map<string, InFlightHistoryRequest>();
const PREFETCH_TTL_MS = 5_000;
const MAX_PREFETCHED_HISTORY_ENTRIES = 4;
const prefetchedHistoryRequests = new Map<string, { page: HistoryPage; expiresAt: number }>();

function consumePrefetchedHistory(path: string): HistoryPage | null {
  const now = Date.now();
  for (const [key, entry] of prefetchedHistoryRequests) {
    if (entry.expiresAt <= now) prefetchedHistoryRequests.delete(key);
  }
  const hit = prefetchedHistoryRequests.get(path);
  if (!hit) return null;
  prefetchedHistoryRequests.delete(path);
  return hit.page;
}

function storePrefetchedHistory(path: string, page: HistoryPage): void {
  prefetchedHistoryRequests.delete(path);
  prefetchedHistoryRequests.set(path, { page, expiresAt: Date.now() + PREFETCH_TTL_MS });
  while (prefetchedHistoryRequests.size > MAX_PREFETCHED_HISTORY_ENTRIES) {
    prefetchedHistoryRequests.delete(prefetchedHistoryRequests.keys().next().value!);
  }
}

async function fetchSessionHistoryOnce(scope: HistoryControllerScope, path: string, signal: AbortSignal, legacyPath?: string): Promise<HistoryPage> {
  const options: RequestInit = { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), cache: "no-store", headers: { Accept: "application/json" } };
  let response = await fetch(path, options);
  if (response.status === 400 && legacyPath) response = await fetch(legacyPath, options);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) throw failureFromResponse(response.status, body);
  if (!body || typeof body !== "object" || typeof (body as { kind?: unknown }).kind !== "string") {
    throw new HistoryTransportError("History response was malformed", { kind: "unknown", message: "History response was malformed", retryable: true });
  }
  const page = body as HistoryPage;
  if (page.kind === "window" && (!Array.isArray(page.items) || page.items.some(item => !item || !isHistoryOrderKey(item.orderKey) || typeof item.entryId !== "string" || typeof item.role !== "string" || !["placeholder", "answer", "full"].includes(item.contentState)))
    || page.kind === "index" && (!Array.isArray(page.nodes) || page.nodes.some(node => !node || !isHistoryOrderKey(node.orderKey)))) {
    throw new HistoryTransportError("History row identity was malformed", { kind: "unknown", message: "History row identity was malformed", retryable: true });
  }
  if (page.kind !== "window" || !page.items.some((item) => item.message && "content" in item.message)) return page;
  // Remote history routes run on the peer and therefore emit local-looking
  // media URLs. Rebind only our own /api/sessions URLs through the current peer
  // proxy; external URLs and already-rewritten URLs remain untouched.
  const items = page.items.map((item) => {
    const message = item.message;
    if (!message || !("content" in message) || !Array.isArray(message.content)) return item;
    let changed = false;
    const content = message.content.map((block) => {
      if (block.type !== "image" || block.source.type !== "url" || typeof block.source.url !== "string" || !block.source.url.startsWith("/api/sessions/")) return block;
      changed = true;
      return { ...block, source: { ...block.source, url: apiPathForPeer(scope.peer ?? undefined, block.source.url.slice(5)) } };
    });
    if (!changed) return item;
    // SAFETY: only URL-backed image blocks are rewritten; all message/content union members retain their original shape.
    return { ...item, message: { ...message, content } as typeof message };
  });
  return items === page.items ? page : { ...page, items };
}

function joinInFlightHistoryRequest(entry: InFlightHistoryRequest, signal: AbortSignal): Promise<HistoryPage> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      entry.waiters -= 1;
      callback();
    };
    const onAbort = () => {
      finish(() => reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError")));
      if (entry.waiters === 0) entry.controller.abort(signal.reason);
    };
    entry.waiters += 1;
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      page => finish(() => resolve(page)),
      error => finish(() => reject(error)),
    );
  });
}

export function fetchSessionHistory(
  scope: HistoryControllerScope,
  request: HistoryRequest,
  signal: AbortSignal,
): Promise<HistoryPage> {
  const path = buildHistoryPath(scope, request);
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"));
  const prefetched = consumePrefetchedHistory(path);
  if (prefetched) return Promise.resolve(prefetched);
  let entry = inFlightHistoryRequests.get(path);
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const legacyPath = request.mode === "content" && request.bulk ? buildHistoryPath(scope, { ...request, bulk: false }) : undefined;
    const promise = fetchSessionHistoryOnce(scope, path, controller.signal, legacyPath).finally(() => {
      if (inFlightHistoryRequests.get(path)?.promise === promise) inFlightHistoryRequests.delete(path);
    });
    entry = { controller, promise, waiters: 0 };
    inFlightHistoryRequests.set(path, entry);
  }
  return joinInFlightHistoryRequest(entry, signal);
}

/**
 * Start a single-use read-only history prefetch in parallel with session lookup
 * on initial ?session= URL restore. If ChatWindow mounts before completion it
 * joins the in-flight request; if it mounts right after completion it consumes
 * the result once without issuing a duplicate roundtrip.
 */
export function prefetchSessionHistory(
  scope: HistoryControllerScope,
  request: HistoryRequest,
  signal: AbortSignal,
): void {
  const path = buildHistoryPath(scope, request);
  if (signal.aborted || inFlightHistoryRequests.has(path) || prefetchedHistoryRequests.has(path)) return;
  void fetchSessionHistory(scope, request, signal)
    .then((page) => {
      if (!signal.aborted) storePrefetchedHistory(path, page);
    })
    .catch(() => {});
}

let activeInitialPrefetch: { sessionId: string; controller: AbortController } | null = null;

export function prefetchLocalInitialSessionHistory(sessionId: string): () => void {
  if (activeInitialPrefetch && activeInitialPrefetch.sessionId !== sessionId) {
    activeInitialPrefetch.controller.abort();
    activeInitialPrefetch = null;
  }
  const controller = new AbortController();
  activeInitialPrefetch = { sessionId, controller };
  prefetchSessionHistory({ sessionId, peer: null }, { mode: "window" }, controller.signal);
  return () => {
    controller.abort();
    if (activeInitialPrefetch?.controller === controller) activeInitialPrefetch = null;
  };
}
