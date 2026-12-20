// Session picks read a small settled window before switching the Reader view.
// The cache is the Reader-owned transcript cache, keyed by peer/session scope.

import { apiPathForPeer } from "./file-api";
import { getSessionViewSnapshot, setSessionViewSnapshot, type TranscriptScope } from "./session-view-cache";
import { emptyTranscript, type Transcript } from "./transcript-store";
import type { AgentMessage } from "./types";

export const SELECT_WAIT_MS = 200;
export const HOVER_PREFETCH_MS = 100;

export interface SessionViewRead {
  snapshotRevision?: string | null;
  treeFormat?: "summary";
  tree?: unknown;
  leafId?: string | null;
  info?: { modified?: string } | null;
  running?: boolean;
  context: {
    messages: AgentMessage[];
    entryIds?: string[];
    oldestEntryId: string | null;
    hasMore: boolean;
    turnsBefore?: number;
    thinkingLevel?: string;
    model?: { provider: string; modelId: string } | null;
  };
  stats?: unknown;
  totalActiveMs?: number;
}

export function sessionViewReadUrl(sessionId: string, force = false, peer?: string | null): string {
  const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1", tree: "summary" });
  if (force) params.set("force", "1");
  return apiPathForPeer(peer ?? undefined, `sessions/${encodeURIComponent(sessionId)}?${params}`);
}

function scopeFor(sessionId: string, peer?: string | null): TranscriptScope {
  return { sessionId, peer: peer ?? null };
}

export function snapshotOfSessionRead(sessionId: string, read: SessionViewRead, peer?: string | null): { scope: TranscriptScope; transcript: Transcript; meta: { modified?: string; running?: boolean } } | null {
  if (read.treeFormat !== "summary" || !read.snapshotRevision) return null;
  const entryIds = read.context.entryIds ?? [];
  const transcript = {
    ...emptyTranscript(),
    messages: read.context.messages,
    entryIds,
    loaded: true,
    before: read.context.hasMore ? read.context.oldestEntryId : null,
    after: null,
    historyCursor: read.context.oldestEntryId,
  } as Transcript;
  return {
    scope: scopeFor(sessionId, peer),
    transcript,
    meta: {
      ...(read.info?.modified ? { modified: read.info.modified } : {}),
      ...(typeof read.running === "boolean" ? { running: read.running } : {}),
    },
  };
}

function messageTimeMs(message: unknown): number | null {
  const timestamp = message && typeof message === "object" ? (message as { timestamp?: unknown }).timestamp : undefined;
  if (typeof timestamp === "number" && Number.isFinite(timestamp)) return timestamp;
  if (typeof timestamp === "string") {
    const parsed = Date.parse(timestamp);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The timestamp used by SessionInfo.modified to decide whether a cached window is stale. */
export function snapshotMayBeStale(transcript: Transcript, lastActivityMs: number | undefined): boolean {
  if (typeof lastActivityMs !== "number" || !Number.isFinite(lastActivityMs)) return false;
  let latest: number | null = null;
  for (const message of transcript.messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const time = messageTimeMs(message);
    if (time !== null && (latest === null || time > latest)) latest = time;
  }
  return latest === null || lastActivityMs > latest;
}

const flights = new Map<string, Promise<void>>();
const revalidations = new Map<string, Promise<void>>();
function flightKey(sessionId: string, peer?: string | null): string { return `${peer ?? ""}\u0000${sessionId}`; }

export function prefetchSessionView(sessionId: string, peer?: string | null): Promise<void> {
  const scope = scopeFor(sessionId, peer);
  if (getSessionViewSnapshot(scope)) return Promise.resolve();
  const key = flightKey(sessionId, peer);
  const inflight = flights.get(key);
  if (inflight) return inflight;
  const flight = (async () => {
    try {
      const response = await fetch(sessionViewReadUrl(sessionId, false, peer));
      if (!response.ok) return;
      const parsed = snapshotOfSessionRead(sessionId, await response.json() as SessionViewRead, peer);
      if (parsed && !getSessionViewSnapshot(parsed.scope)) setSessionViewSnapshot(parsed.scope, parsed.transcript, parsed.meta);
    } catch {
      // The normal session reader retries/loads when the user opens it.
    }
  })();
  flights.set(key, flight);
  void flight.finally(() => flights.delete(key));
  return flight;
}

/** Re-read a stale cached window without replacing a newer navigation's snapshot. */
export function revalidateSessionView(sessionId: string, peer?: string | null): Promise<void> {
  const scope = scopeFor(sessionId, peer);
  const key = flightKey(sessionId, peer);
  const inflight = revalidations.get(key);
  if (inflight) return inflight;
  const base = getSessionViewSnapshot(scope);
  if (!base) return prefetchSessionView(sessionId, peer);
  const flight = (async () => {
    try {
      const response = await fetch(sessionViewReadUrl(sessionId, true, peer));
      if (!response.ok) return;
      const parsed = snapshotOfSessionRead(sessionId, await response.json() as SessionViewRead, peer);
      if (!parsed) return;
      // A later navigation may have installed a newer snapshot while this read
      // was in flight. Never let this stale request overwrite it.
      if (getSessionViewSnapshot(scope) !== base) return;
      setSessionViewSnapshot(parsed.scope, parsed.transcript, parsed.meta);
    } catch {
      // The chat reads the session itself when it opens.
    }
  })();
  revalidations.set(key, flight);
  void flight.finally(() => revalidations.delete(key));
  return flight;
}

let hoverTimer: ReturnType<typeof setTimeout> | undefined;
export function prefetchSessionViewOnHover(sessionId: string, peer?: string | null): void {
  if (hoverTimer !== undefined) clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => { void prefetchSessionView(sessionId, peer); }, HOVER_PREFETCH_MS);
}
export function cancelHoverPrefetch(): void {
  if (hoverTimer !== undefined) clearTimeout(hoverTimer);
  hoverTimer = undefined;
}

let navigationEpoch = 0;
export function noteSessionNavigation(): void { navigationEpoch++; }

export function selectWhenSessionViewReady(
  sessionId: string,
  select: () => void,
  maxWaitMs = SELECT_WAIT_MS,
  peer?: string | null,
  lastActivityMs?: number,
): void {
  const epoch = ++navigationEpoch;
  const scope = scopeFor(sessionId, peer);
  const cached = getSessionViewSnapshot(scope);
  if (cached && !snapshotMayBeStale(cached, lastActivityMs)) { select(); return; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, maxWaitMs); });
  const read = cached ? revalidateSessionView(sessionId, peer) : prefetchSessionView(sessionId, peer);
  void Promise.race([read, timeout]).then(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (epoch === navigationEpoch) select();
  });
}

export function resetSessionViewPrefetchForTests(): void {
  flights.clear();
  revalidations.clear();
  cancelHoverPrefetch();
  navigationEpoch = 0;
}
