import { closeSync, constants, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { normalize } from "node:path";
import { createWorktreeBindingCollector, WORKTREE_BINDING_CUSTOM_TYPE, WORKTREE_CREATION_CUSTOM_TYPE, type WorktreeBindingRecord } from "./worktree-bindings";
import type { SessionEntry, SessionInfo } from "./types";

const WINDOW_BYTES = 64 * 1024;
type Session = Pick<SessionInfo, "id" | "path" | "cwd" | "created" | "name">;

function sameVersion(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Read only a complete, stable tail; it proves positive managed records, never absence. */
export function readRecentManagedBindings(session: Session, projectRoot: string, paths: readonly string[]): WorktreeBindingRecord[] {
  let fd: number | undefined;
  try {
    fd = openSync(session.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(fd);
    if (!before.isFile() || !sameVersion(before, statSync(session.path))) return [];
    const headerBytes = Buffer.alloc(Math.min(WINDOW_BYTES, before.size));
    const headerLength = readSync(fd, headerBytes, 0, headerBytes.length, 0);
    const headerEnd = headerBytes.indexOf(10, 0);
    if (headerEnd < 0 || headerEnd >= headerLength) return [];
    const header = JSON.parse(headerBytes.subarray(0, headerEnd).toString("utf8")) as Record<string, unknown>;
    if (header.type !== "session" || header.id !== session.id || header.cwd !== session.cwd
      || typeof header.timestamp !== "string" || Date.parse(header.timestamp) !== Date.parse(session.created)) return [];
    const offset = Math.max(0, before.size - WINDOW_BYTES);
    const tail = Buffer.alloc(before.size - offset);
    if (readSync(fd, tail, 0, tail.length, offset) !== tail.length || !tail.length || tail[tail.length - 1] !== 10) return [];
    const first = offset === 0 ? 0 : tail.indexOf(10) + 1;
    if (first <= 0 && offset !== 0) return [];
    const lines = tail.subarray(first).toString("utf8").split("\n").filter((line) => line.trim());
    const entries = lines.map((line) => JSON.parse(line) as SessionEntry);
    const collector = createWorktreeBindingCollector(session, projectRoot, paths);
    const begins = new Map<string, { path: string; binding: boolean }>();
    const confirmed = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") return [];
      collector.add(entry);
      if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
      const data = entry.data as Record<string, unknown>;
      if (data.projectRoot !== projectRoot || typeof data.worktreePath !== "string") continue;
      const path = normalize(data.worktreePath);
      if (entry.customType === WORKTREE_CREATION_CUSTOM_TYPE && data.version === 1 && typeof data.operationId === "string") {
        if (data.action === "begin") begins.set(data.operationId, { path, binding: false });
        else if (data.action === "settled") {
          const begin = begins.get(data.operationId);
          if (begin?.path === path && begin.binding) confirmed.add(path);
          begins.delete(data.operationId);
        }
      } else if (entry.customType === WORKTREE_BINDING_CUSTOM_TYPE && data.version === 1 && data.action === "bind" && data.relation === "creator") {
        for (const begin of begins.values()) if (begin.path === path) begin.binding = true;
      }
    }
    if (collector.uncertain() || !sameVersion(before, fstatSync(fd)) || !sameVersion(before, statSync(session.path))) return [];
    return collector.records().filter((record) => record.relation === "creator" && confirmed.has(normalize(record.worktreePath)));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
