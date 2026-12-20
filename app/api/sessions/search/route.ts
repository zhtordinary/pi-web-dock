import { NextResponse } from "next/server";
import { listAllSessions, listArchivedSessions } from "@/lib/session-reader";
import { selectHiddenSessions } from "@/lib/hidden-filter";
import { readFavoriteState } from "@/lib/favorite-state";
import { readSessionCategoryState, sessionCategoryFromState } from "@/lib/session-category-state";
import { matchesSessionStorageScope, type SessionStorageScope } from "@/lib/session-storage-scope";
import { countQueryInSessionFile, sessionIdMatchesQuery } from "@/lib/session-search";
import { configuredPeerList, localDeviceId, localDeviceIdentity, readActivityConfig } from "@/lib/activity-peers";
import { listSessionMoveIntents } from "@/lib/session-archive-intent";
import { pendingArchiveSessionIds } from "@/lib/session-archive-visibility";
import type { SessionInfo, SessionSearchResult } from "@/lib/types";
import { applySubprojectAssignments } from "@/lib/subproject-state";

const MAX_RESULTS = 50;
const MAX_PARALLEL = 8;
const PEER_TIMEOUT_MS = 3_000;
type CollectionScope = "local" | "hidden" | "favorites" | "to_discuss" | "to_revise" | "to_verify" | "completed";
const TIME_RANGE_VALUES = new Set(["1", "3", "7", "14", "30", "90"]);
const DAY_MS = 24 * 60 * 60 * 1000;

function parseTimeRangeDays(value: string | null): number | null {
  if (!value || value === "all") return null;
  return TIME_RANGE_VALUES.has(value) ? Number(value) : null;
}

function isWithinTimeRange(modified: string, days: number | null, nowMs: number): boolean {
  if (days === null) return true;
  const timestamp = Date.parse(modified);
  return Number.isFinite(timestamp) && timestamp >= nowMs - days * DAY_MS;
}

interface FileMatch {
  incomplete?: boolean;
  snippets: string[];
  matchCount: number;
  contentMatchCount: number;
  titleMatchCount: number;
  idMatch: boolean;
}

interface SearchBatch {
  sessions: SessionSearchResult[];
  incomplete: boolean;
  unavailableDevices: Array<{ id: string; name: string }>;
}

/** Scan one session file for visible content/titles. */
async function searchSessionFile(path: string, q: string, signal?: AbortSignal): Promise<FileMatch | null> {
  let result;
  try {
    result = await countQueryInSessionFile(path, q, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    return { incomplete: true, snippets: [], matchCount: 0, contentMatchCount: 0, titleMatchCount: 0, idMatch: false };
  }
  if (result.matchCount === 0 && !result.incomplete) return null;
  return { ...result, idMatch: false };
}

function sortSearchResults(hits: SessionSearchResult[]): SessionSearchResult[] {
  return hits.sort((a, b) => {
    if (Boolean(a.idMatch) !== Boolean(b.idMatch)) return a.idMatch ? -1 : 1;
    return (a.activityAt ?? a.modified) === (b.activityAt ?? b.modified)
      ? (a.device?.id ?? "").localeCompare(b.device?.id ?? "")
      : (a.activityAt ?? a.modified) < (b.activityAt ?? b.modified) ? 1 : -1;
  });
}

function searchActivityTime(session: SessionInfo): string {
  return session.modified;
}

async function searchLocalSessions(q: string, archived: boolean, scope: CollectionScope, days: number | null, signal?: AbortSignal): Promise<SearchBatch> {
  const listed = applySubprojectAssignments(archived ? await listArchivedSessions() : await listAllSessions());
  const categoryState = readSessionCategoryState();
  const favoriteIds = new Set(readFavoriteState().sessions);
  const hiddenIds = new Set(selectHiddenSessions(listed).map((session) => session.id));
  const pendingIds = pendingArchiveSessionIds(listSessionMoveIntents(localDeviceId()), listed);
  const storageScope: SessionStorageScope = scope === "local" ? "normal" : scope;
  const sessions: SessionInfo[] = listed.filter((session) => !pendingIds.has(session.id) && matchesSessionStorageScope(storageScope, {
    archived: session.archived,
    category: sessionCategoryFromState(categoryState, session.id),
    favorite: favoriteIds.has(session.id),
    hidden: hiddenIds.has(session.id),
  }));

  // Newest first; stop scanning once the result cap is reached.
  const nowMs = Date.now();
  const ordered = [...sessions].sort((a, b) =>
    a.modified < b.modified ? 1 : -1
  ).map((session) => ({
    session,
    activityAt: searchActivityTime(session),
  })).sort((a, b) => a.activityAt < b.activityAt ? 1 : -1)
    .filter(({ activityAt }) => isWithinTimeRange(activityAt, days, nowMs));
  // Resolve ID matches from the session catalog first. A UUID fragment may also
  // appear in collaboration messages, so content hits must never crowd the
  // session whose own ID matches the query out of the result cap.
  const idMatches = ordered.filter(({ session }) => sessionIdMatchesQuery(session.id, q));
  const idMatchIds = new Set(idMatches.map(({ session }) => session.id));
  const surfacedIdMatches = idMatches.slice(0, MAX_RESULTS);
  // ID priority decides admission/ranking, but it must not erase other source
  // classifications. The same bounded pool scans surfaced ID and content
  // candidates; an unreadable ID file still remains a valid ID-only hit.
  const contentCandidates = ordered.filter(({ session }) => !idMatchIds.has(session.id));
  const scanCandidates = [...surfacedIdMatches, ...contentCandidates];
  const idCandidateIds = new Set(surfacedIdMatches.map(({ session }) => session.id));
  const scanResults = new Map<string, FileMatch | null>();
  const maxContentMatches = Math.max(0, MAX_RESULTS - surfacedIdMatches.length);
  let contentMatches = 0;
  let incomplete = false;
  let next = 0;
  const flightHook = (globalThis as { __piSearchScanFlight?: (delta: number) => void }).__piSearchScanFlight;
  const workerCount = Math.min(MAX_PARALLEL, scanCandidates.length);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push((async () => {
      while (next < scanCandidates.length) {
        if (signal?.aborted) throw new Error("Search aborted");
        const candidate = scanCandidates[next++];
        const isIdCandidate = idCandidateIds.has(candidate.session.id);
        if (!isIdCandidate && contentMatches >= maxContentMatches) return;
        flightHook?.(1);
        let found: FileMatch | null;
        try {
          found = await searchSessionFile(candidate.session.path, q, signal);
        } finally {
          flightHook?.(-1);
        }
        scanResults.set(candidate.session.id, found);
        if (found?.incomplete) incomplete = true;
        if (!isIdCandidate && found?.matchCount) contentMatches += 1;
      }
    })());
  }
  await Promise.all(workers);

  const idHits: SessionSearchResult[] = surfacedIdMatches.map(({ session, activityAt }) => ({
    ...session,
    ...(scanResults.get(session.id) ?? { snippets: [], matchCount: 0, contentMatchCount: 0, titleMatchCount: 0 }),
    idMatch: true,
    activityAt,
  } as SessionSearchResult));
  const hits: SessionSearchResult[] = [...idHits];
  for (const candidate of contentCandidates) {
    if (hits.length >= MAX_RESULTS) break;
    const found = scanResults.get(candidate.session.id);
    if (found) hits.push({ ...candidate.session, ...found, activityAt: candidate.activityAt } as SessionSearchResult);
  }

  const device = localDeviceIdentity(readActivityConfig(), new Date().toISOString());
  const finalPendingIds = pendingArchiveSessionIds(listSessionMoveIntents(device.id), listed);
  return {
    sessions: sortSearchResults(hits
      .filter((hit) => !finalPendingIds.has(hit.id) && (hit.matchCount > 0 || hit.idMatch))
      .map((hit) => ({ ...hit, device, favorite: !archived && storageScope === "favorites" }))).slice(0, MAX_RESULTS),
    incomplete,
    unavailableDevices: [],
  };
}

async function searchPeerSessions(
  peer: { id: string; name: string; url: string },
  q: string,
  archived: boolean,
  scope: CollectionScope,
  days: number | null,
  signal?: AbortSignal,
): Promise<SearchBatch> {
  const controller = new AbortController();
  const abortFromRequest = () => controller.abort();
  signal?.addEventListener("abort", abortFromRequest, { once: true });
  const timeout = setTimeout(() => controller.abort(), PEER_TIMEOUT_MS);
  try {
    const target = new URL("/api/sessions/search", peer.url);
    if (target.protocol !== "http:" && target.protocol !== "https:") return { sessions: [], incomplete: false, unavailableDevices: [{ id: peer.id, name: peer.name }] };
    target.searchParams.set("q", q);
    target.searchParams.set("archived", archived ? "1" : "0");
    target.searchParams.set("scope", scope);
    if (days !== null) target.searchParams.set("days", String(days));
    // Peer must scan only its own files; otherwise an all-device request fans
    // out recursively through every device.
    target.searchParams.set("local", "1");
    const response = await fetch(target, {
      cache: "no-store",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json() as { sessions?: unknown; incomplete?: unknown; archiveIntentProtocol?: unknown };
    if (!Array.isArray(payload.sessions) || payload.archiveIntentProtocol !== 1) throw new Error("archive status unavailable");
    const nowMs = Date.now();
    const device = {
      id: peer.id,
      name: peer.name,
      url: peer.url,
      online: true,
      lastSeenAt: new Date().toISOString(),
    };
    return {
      sessions: payload.sessions.filter((hit): hit is SessionSearchResult => Boolean(hit && typeof hit === "object"))
        .filter((hit) => isWithinTimeRange(hit.activityAt ?? hit.modified, days, nowMs))
        .map((hit) => ({ ...hit, device })),
      incomplete: payload.incomplete === true,
      unavailableDevices: [],
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    // Keep local/other peer results, but report that this online target did not
    // complete so an empty result is not mistaken for a definite no-match.
    return { sessions: [], incomplete: false, unavailableDevices: [{ id: peer.id, name: peer.name }] };
  } finally {
    signal?.removeEventListener("abort", abortFromRequest);
    clearTimeout(timeout);
  }
}

async function searchAllDevices(q: string, archived: boolean, scope: CollectionScope, days: number | null, signal?: AbortSignal): Promise<SearchBatch> {
  const config = readActivityConfig();
  const local = localDeviceIdentity(config, new Date().toISOString());
  const peers = configuredPeerList(config, local);
  const [localHits, ...peerHits] = await Promise.all([
    searchLocalSessions(q, archived, scope, days, signal),
    ...peers.map((peer) => searchPeerSessions(peer, q, archived, scope, days, signal)),
  ]);
  return {
    sessions: sortSearchResults([localHits.sessions, ...peerHits.map((batch) => batch.sessions)].flat()).slice(0, MAX_RESULTS),
    incomplete: localHits.incomplete || peerHits.some((batch) => batch.incomplete),
    unavailableDevices: peerHits.flatMap((batch) => batch.unavailableDevices),
  };
}

async function searchOneDevice(deviceId: string, q: string, archived: boolean, scope: CollectionScope, days: number | null, signal?: AbortSignal): Promise<SearchBatch> {
  const config = readActivityConfig();
  const local = localDeviceIdentity(config, new Date().toISOString());
  if (deviceId === local.id) return searchLocalSessions(q, archived, scope, days, signal);
  const peer = configuredPeerList(config, local).find((candidate) => candidate.id === deviceId);
  return peer
    ? searchPeerSessions(peer, q, archived, scope, days, signal)
    : { sessions: [], incomplete: true, unavailableDevices: [{ id: deviceId, name: deviceId }] };
}

export async function GET(req: Request) {
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return NextResponse.json({ error: "Invalid URL" }, { status: 400 });
  }
  const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
  // Require at least 2 characters to avoid huge result sets from single chars.
  if (q.length < 2) return NextResponse.json({ sessions: [] });

  const archived = url.searchParams.get("archived") === "1";
  const scopeParam = url.searchParams.get("scope") ?? "local";
  const isCollection = scopeParam === "hidden" || scopeParam === "favorites" || scopeParam === "to_discuss" || scopeParam === "to_revise" || scopeParam === "to_verify" || scopeParam === "completed";
  const scope: CollectionScope = isCollection ? (scopeParam as CollectionScope) : "local";
  const days = parseTimeRangeDays(url.searchParams.get("days"));
  const deviceId = url.searchParams.get("device");
  const localOnly = url.searchParams.get("local") === "1";
  try {
    const result = localOnly
      ? await searchLocalSessions(q, archived, scope, days, req.signal)
      : deviceId && deviceId !== "all"
        ? await searchOneDevice(deviceId, q, archived, scope, days, req.signal)
        : scopeParam === "all"
          ? await searchAllDevices(q, archived, "local", days, req.signal)
          : isCollection
            ? await searchAllDevices(q, archived, scope, days, req.signal)
            : await searchLocalSessions(q, archived, scope, days, req.signal);
    return NextResponse.json({
      archiveIntentProtocol: 1,
      sessions: result.sessions,
      ...(result.incomplete || result.unavailableDevices.length > 0
        ? { incomplete: true, unavailableDevices: result.unavailableDevices }
        : { incomplete: false, unavailableDevices: [] }),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (req.signal.aborted) return new NextResponse(null, { status: 499 });
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
