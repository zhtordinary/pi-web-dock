import { constants, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { isAbsolute, join, resolve } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { getProjectTrustStatus } from "./project-trust";
import { PROJECT_SETTINGS_MAX_BYTES, readRegularFileText } from "./regular-file";
import { readSessionAutoCompaction, SESSION_AUTO_COMPACTION_TYPE } from "./session-auto-compaction";

// Streamed with a fixed 64 KiB buffer keeping only explicit auto-compaction
// markers, so large sessions (>64 MiB) remain readable without pinning heap.
const MAX_STATE_FILE_BYTES = 512 * 1024 * 1024;
const MAX_STATE_LINE_BYTES = 8 * 1024 * 1024;
const MAX_STATE_ENTRIES = 10_000;
const MAX_VERIFIED_STATE_CACHE = 32;

interface VerifiedPersistedStateFile {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  cwd: unknown;
  autoCompactionEnabled: boolean | undefined;
}

const verifiedStateCache = new Map<string, VerifiedPersistedStateFile>();

function matchesFileVersion(cached: VerifiedPersistedStateFile, stat: Stats): boolean {
  return cached.dev === stat.dev
    && cached.ino === stat.ino
    && cached.size === stat.size
    && cached.mtimeMs === stat.mtimeMs
    && cached.ctimeMs === stat.ctimeMs;
}

function sameStatIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

function storeVerifiedState(key: string, value: VerifiedPersistedStateFile): void {
  verifiedStateCache.delete(key);
  verifiedStateCache.set(key, value);
  while (verifiedStateCache.size > MAX_VERIFIED_STATE_CACHE) {
    const oldest = verifiedStateCache.keys().next().value;
    if (oldest === undefined) break;
    verifiedStateCache.delete(oldest);
  }
}

function readInheritedCompaction(cwd: unknown, agentDir: string): boolean {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Persisted session cwd is unavailable");
  const projectTrusted = getProjectTrustStatus(cwd, agentDir).trusted;
  const settings = SettingsManager.fromStorage({
    withLock(scope, read) {
      const path = scope === "global" ? join(agentDir, "settings.json") : join(cwd, ".pi", "settings.json");
      const text = readRegularFileText(path, PROJECT_SETTINGS_MAX_BYTES);
      if (text !== undefined) {
        const value: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid inherited session settings");
        const compaction = (value as { compaction?: unknown }).compaction;
        if (compaction !== undefined && (!compaction || typeof compaction !== "object" || Array.isArray(compaction)
          || ((compaction as { enabled?: unknown }).enabled !== undefined
            && typeof (compaction as { enabled?: unknown }).enabled !== "boolean"))) {
          throw new Error("Invalid inherited automatic compaction state");
        }
      }
      if (read(text) !== undefined) throw new Error("Session settings observation cannot write");
    },
  }, { projectTrusted });
  const errors = settings.drainErrors();
  if (errors.length) throw errors[0].error;
  return settings.getCompactionEnabled();
}

/** Reuse a verified SessionReadSnapshot instead of scanning the same JSONL again. */
export function readPersistedSessionStateFromEntries(
  entries: readonly unknown[],
  cwd: unknown,
  agentDir = getAgentDir(),
): { autoCompactionEnabled: boolean; autoCompactionSource?: "inherited" } {
  const autoCompactionEnabled = readSessionAutoCompaction(entries);
  if (autoCompactionEnabled !== undefined) return { autoCompactionEnabled };
  return { autoCompactionEnabled: readInheritedCompaction(cwd, agentDir), autoCompactionSource: "inherited" };
}

/** Observe session overrides or their effective inherited settings without creating a runtime or writing files. */
export async function readPersistedSessionState(filePath: string, sessionId: string, agentDir = getAgentDir()): Promise<{
  autoCompactionEnabled: boolean;
  autoCompactionSource?: "inherited";
}> {
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size === 0 || before.size > MAX_STATE_FILE_BYTES) {
      throw new Error("Persisted session state is unavailable");
    }
    const cacheKey = `${resolve(filePath)}\0${sessionId}`;
    const cached = verifiedStateCache.get(cacheKey);
    if (cached && matchesFileVersion(cached, before)) {
      const pathStat = await lstat(filePath);
      if (pathStat.isFile() && sameStatIdentity(before, pathStat)) {
        verifiedStateCache.delete(cacheKey);
        verifiedStateCache.set(cacheKey, cached);
        if (cached.autoCompactionEnabled !== undefined) return { autoCompactionEnabled: cached.autoCompactionEnabled };
        return { autoCompactionEnabled: readInheritedCompaction(cached.cwd, agentDir), autoCompactionSource: "inherited" };
      }
      verifiedStateCache.delete(cacheKey);
    }
    const entries: unknown[] = [];
    let headerRead = false;
    let cwd: unknown;
    const consume = (line: string) => {
      if (Buffer.byteLength(line) > MAX_STATE_LINE_BYTES) throw new Error("Persisted session state exceeds its read limit");
      if (!line.trim()) return;
      const entry: unknown = JSON.parse(line);
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid persisted session state");
      const value = entry as { type?: unknown; id?: unknown; customType?: unknown; cwd?: unknown };
      if (!headerRead) {
        if (value.type !== "session" || value.id !== sessionId) throw new Error("Persisted session identity changed");
        headerRead = true;
        cwd = value.cwd;
      } else if (value.type === "session") {
        throw new Error("Conflicting persisted session identity");
      } else if (value.type === "custom" && value.customType === SESSION_AUTO_COMPACTION_TYPE) {
        entries.push(entry);
        if (entries.length > MAX_STATE_ENTRIES) throw new Error("Persisted session state exceeds its read limit");
      }
    };
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let pending: string[] = [];
    let pendingBytes = 0;
    let position = 0;
    while (position < before.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, before.size - position), position);
      if (!bytesRead) throw new Error("Persisted session changed during the state read");
      position += bytesRead;
      const text = decoder.write(buffer.subarray(0, bytesRead));
      let start = 0;
      for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
        if (pending.length === 0) {
          consume(text.slice(start, newline));
        } else {
          pending.push(text.slice(start, newline));
          consume(pending.join(""));
          pending = [];
          pendingBytes = 0;
        }
        start = newline + 1;
      }
      if (start < text.length) {
        const tailChunk = text.slice(start);
        pending.push(tailChunk);
        pendingBytes += Buffer.byteLength(tailChunk);
        if (pendingBytes > MAX_STATE_LINE_BYTES) throw new Error("Persisted session state exceeds its read limit");
      }
    }
    const endText = decoder.end();
    if (pending.length === 0) {
      if (endText) consume(endText);
    } else {
      if (endText) pending.push(endText);
      consume(pending.join(""));
    }
    const after = await file.stat();
    const path = await lstat(filePath);
    if (!headerRead || !path.isFile() || !sameStatIdentity(before, after) || !sameStatIdentity(path, after)) {
      throw new Error("Persisted session changed during the state read");
    }
    const autoCompactionEnabled = readSessionAutoCompaction(entries);
    storeVerifiedState(cacheKey, {
      dev: before.dev,
      ino: before.ino,
      size: before.size,
      mtimeMs: before.mtimeMs,
      ctimeMs: before.ctimeMs,
      cwd,
      autoCompactionEnabled,
    });
    if (autoCompactionEnabled !== undefined) return { autoCompactionEnabled };
    return { autoCompactionEnabled: readInheritedCompaction(cwd, agentDir), autoCompactionSource: "inherited" };
  } finally {
    await file.close();
  }
}
