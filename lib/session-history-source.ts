import { stat } from "node:fs/promises";
import { resolveSessionPathAtPath, resolveSessionPathReadOnly } from "./session-reader";
import { getSessionReadSnapshotAsync, type SessionReadSnapshot } from "./session-read-cache";
import { getSessionHistoryTailRead, getSessionTailReadAsync, type SessionTailRead } from "./session-tail-reader";
import { createHistoryProjection, HistoryReadError, type HistoryProjection } from "./session-history";
import type { HistoryRequest } from "./session-history-types";

// Only immutable disk snapshots are memoized. Weak keys follow the existing
// read-cache eviction; each snapshot keeps at most two branch projections.
const diskProjections = new WeakMap<SessionReadSnapshot, Map<string, HistoryProjection>>();
const tailProjections = new WeakMap<SessionTailRead, Map<string, HistoryProjection>>();
const MAX_BRANCH_PROJECTIONS = 2;
const TAIL_HISTORY_FILE_BYTES = 64 * 1024 * 1024;
const CONVERSATION_ENTRY_TYPES = new Set(["message", "compaction", "branch_summary"]);

function diskProjection(snapshot: SessionReadSnapshot, sessionId: string, leafId?: string | null): HistoryProjection {
  const branchKey = JSON.stringify({ leafId });
  let branches = diskProjections.get(snapshot);
  const cached = branches?.get(branchKey);
  if (cached && cached.sessionId === sessionId) return cached;
  const projection = createHistoryProjection(snapshot.entries, {
    sessionId, leafId, currentLeafId: snapshot.leafId, cwd: snapshot.header?.cwd,
    sourceRevision: JSON.stringify([
      snapshot.path, snapshot.fileDev, snapshot.fileIno, snapshot.fileSize,
      snapshot.fileMtimeMs, snapshot.fileCtimeMs, snapshot.entries.length, snapshot.entries.at(-1)?.id ?? null,
    ]),
  });
  if (!branches) {
    branches = new Map();
    diskProjections.set(snapshot, branches);
  }
  branches.delete(branchKey);
  branches.set(branchKey, projection);
  while (branches.size > MAX_BRANCH_PROJECTIONS) branches.delete(branches.keys().next().value!);
  return projection;
}

function tailLeafId(entries: readonly { id?: string; parentId?: string | null; type?: string }[]): string | null {
  const raw = entries.at(-1)?.id ?? null;
  if (!raw) return null;
  const byId = new Map(entries.filter((entry): entry is typeof entry & { id: string } => typeof entry.id === "string").map((entry) => [entry.id, entry]));
  let current = byId.get(raw);
  const visited = new Set<string>();
  while (current?.id && !visited.has(current.id)) {
    visited.add(current.id);
    if (CONVERSATION_ENTRY_TYPES.has(current.type ?? "")) return raw;
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return entries.findLast((entry) => typeof entry.id === "string" && CONVERSATION_ENTRY_TYPES.has(entry.type ?? ""))?.id ?? raw;
}

function tailContainsEntry(tail: Awaited<ReturnType<typeof getSessionHistoryTailRead>>, entryId: string): boolean {
  const leafId = tailLeafId(tail.entries);
  if (!leafId) return false;
  const byId = new Map(tail.entries.filter((entry) => typeof entry.id === "string").map((entry) => [entry.id, entry]));
  let current = byId.get(leafId);
  const visited = new Set<string>();
  while (current?.id && !visited.has(current.id)) {
    if (current.id === entryId) return true;
    visited.add(current.id);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return false;
}

function tailProjection(
  tail: SessionTailRead,
  sessionId: string,
): HistoryProjection {
  let cachedBySession = tailProjections.get(tail);
  const existing = cachedBySession?.get(sessionId);
  if (existing) return existing;
  const leafId = tail.effectiveLeafId ?? tailLeafId(tail.entries);
  const projection = createHistoryProjection(tail.entries, {
    sessionId,
    currentLeafId: leafId,
    cwd: tail.header.cwd,
    physicalOrdinalBase: tail.physicalOrdinalBase,
    firstUserEntryIdOverride: tail.firstUserEntryId,
    nodeCountOverride: tail.nodeCount,
    totalMessagesOverride: tail.totalMessages,
    displayInputsOverride: tail.displayInputs,
    clientMessageIdsOverride: tail.clientMessageIds,
    sourceRevision: JSON.stringify([
      "tail", tail.path, tail.fileDev, tail.fileIno, tail.fileSize,
      tail.fileMtimeMs, tail.fileCtimeMs, tail.rawLeafId, tail.beforeEntryId,
    ]),
    partial: { beforeEntryId: tail.beforeEntryId, totalMessages: tail.totalMessages, atEnd: true },
  });
  if (!cachedBySession) {
    cachedBySession = new Map();
    tailProjections.set(tail, cachedBySession);
  }
  cachedBySession.delete(sessionId);
  cachedBySession.set(sessionId, projection);
  while (cachedBySession.size > MAX_BRANCH_PROJECTIONS) cachedBySession.delete(cachedBySession.keys().next().value!);
  return projection;
}

function canUseTail(request: HistoryRequest | undefined, leafId: string | null | undefined): boolean {
  if (!request || leafId !== undefined) return false;
  if (request.mode === "window") {
    return request.around === undefined && request.before === undefined && request.after === undefined
      && request.from === undefined && request.to === undefined;
  }
  return request.mode === "content";
}

/** Capture entries and leaf from one source without starting/navigating a runtime. */
export async function loadSessionHistoryProjection(
  sessionId: string,
  leafId?: string | null,
  request?: HistoryRequest,
): Promise<HistoryProjection> {
  const path = request?.sessionPath
    ? resolveSessionPathAtPath(sessionId, request.sessionPath)
    : await resolveSessionPathReadOnly(sessionId);
  if (!path) throw new HistoryReadError(404, "history_session_not_found", "Session not found");

  if (canUseTail(request, leafId)) {
    try {
      if ((await stat(path)).size >= TAIL_HISTORY_FILE_BYTES) {
        // A cold content miss must not read the entire prefix just to fall back to it.
        const probe = request?.mode === "content" ? await getSessionTailReadAsync(path) : undefined;
        if (!probe || (probe.header.id === sessionId && probe.header.version === 3 && request?.mode === "content"
          && request.entryId && tailContainsEntry(probe, request.entryId))) {
          const tail = probe?.historyMetadata ? probe : await getSessionHistoryTailRead(path);
          if (tail.historyMetadata && tail.fileSize >= TAIL_HISTORY_FILE_BYTES && tail.header.id === sessionId
            && (request?.mode !== "content" || tailContainsEntry(tail, request.entryId))) {
            return tailProjection(tail, sessionId);
          }
        }
      }
    } catch {
      // A bounded tail is an optimization only; the canonical full snapshot
      // remains the read-only recovery path for races and malformed tails.
    }
  }
  const snapshot = await getSessionReadSnapshotAsync(path);
  if (snapshot.header?.id !== sessionId) throw new HistoryReadError(409, "history_session_identity_changed", "Session identity changed while loading history");
  return diskProjection(snapshot, sessionId, leafId);
}
