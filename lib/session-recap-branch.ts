import { getSessionReadBranch, getSessionReadSnapshotAsync, resolveEffectiveLeafId } from "./session-read-cache";
import { applySessionRecapEntry, readSessionRecap, type SessionRecapSummary } from "./session-recap";
import type { SessionTailRead } from "./session-tail-reader";
import type { SessionEntry } from "./types";

type Fingerprint = { size: number; mtimeMs: number; ctimeMs: number; dev: number; ino: number };

// Bound the fallback for oversized, legacy, or malformed histories independently of list size.
let activeReads = 0;
const waiters: Array<() => void> = [];
async function withReadSlot<T>(read: () => Promise<T>): Promise<T> {
  if (activeReads >= 2) await new Promise<void>((resolve) => waiters.push(resolve));
  else activeReads++;
  try { return await read(); }
  finally {
    const next = waiters.shift();
    if (next) next();
    else activeReads--;
  }
}

function replayTrailingRecap(base: SessionRecapSummary, trailing: SessionEntry[]): SessionRecapSummary {
  let recap: SessionRecapSummary | undefined = base;
  for (let index = trailing.length - 1; index >= 0; index--) {
    recap = applySessionRecapEntry(recap, trailing[index]);
  }
  return recap ?? base;
}

function completeTailRecap(tail: SessionTailRead): { recap?: SessionRecapSummary } | undefined {
  if (!tail.coversEntireFile || tail.header.version !== 3) return undefined;
  const byId = new Map<string, SessionEntry>();
  for (const entry of tail.entries) {
    if (typeof entry.id !== "string" || !entry.id || byId.has(entry.id)
      || (entry.parentId !== null && (typeof entry.parentId !== "string" || !byId.has(entry.parentId)))) return undefined;
    byId.set(entry.id, entry);
  }
  const trailing: SessionEntry[] = [];
  const leaf = resolveEffectiveLeafId(tail.rawLeafId, tail.entries);
  for (let entry = leaf ? byId.get(leaf) : undefined; entry; entry = entry.parentId ? byId.get(entry.parentId) : undefined) {
    const recap = readSessionRecap(entry);
    if (recap) return { recap: replayTrailingRecap(recap, trailing) };
    if (entry.type === "custom" && (entry.customType === "session-recap-title:result" || entry.customType === "session-recap-title:attempt")) {
      trailing.push(entry);
    }
  }
  return {};
}

/** Read the same effective branch as the transcript, and reject a changed file. */
export async function readEffectiveSessionRecap(
  path: string,
  sessionId: string,
  fingerprint: Fingerprint,
  tail?: SessionTailRead,
): Promise<SessionRecapSummary | undefined> {
  if (tail && tail.header.id === sessionId && tail.fileSize === fingerprint.size && tail.fileMtimeMs === fingerprint.mtimeMs
    && tail.fileCtimeMs === fingerprint.ctimeMs && tail.fileDev === fingerprint.dev && tail.fileIno === fingerprint.ino) {
    const complete = completeTailRecap(tail);
    if (complete) return complete.recap;
  }
  return withReadSlot(async () => {
    const snapshot = await getSessionReadSnapshotAsync(path);
    if (snapshot.header?.id !== sessionId || snapshot.fileSize !== fingerprint.size || snapshot.fileMtimeMs !== fingerprint.mtimeMs
      || snapshot.fileCtimeMs !== fingerprint.ctimeMs || snapshot.fileDev !== fingerprint.dev || snapshot.fileIno !== fingerprint.ino) {
      throw new Error("Session changed while reading branch recap");
    }
    const branch = getSessionReadBranch(snapshot);
    const trailing: SessionEntry[] = [];
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index];
      const recap = readSessionRecap(entry);
      if (recap) return replayTrailingRecap(recap, trailing);
      if (entry.type === "custom" && (entry.customType === "session-recap-title:result" || entry.customType === "session-recap-title:attempt")) {
        trailing.push(entry);
      }
    }
    return undefined;
  });
}
