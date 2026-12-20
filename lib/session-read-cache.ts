import { closeSync, fstatSync, openSync, readSync, statSync, promises as fsPromises, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import { SessionManager, buildSessionContext as piBuildSessionContext } from "@earendil-works/pi-coding-agent";
import { invalidateSessionTailReadCache } from "./session-tail-reader";
import { createForegroundHttpYield } from "./foreground-http-priority";
import type { SessionEntry, SessionHeader } from "./types";

/** Entry types that represent real conversation content. */
const CONVERSATION_ENTRY_TYPES = new Set(["message", "compaction", "branch_summary"]);

/**
 * Entry types that are internal metadata and should not determine the
 * conversation's main line when they appear as the physical leaf.
 */
const METADATA_ONLY_ENTRY_TYPES = new Set(["custom", "custom_message", "usage", "label", "context_edit", "session_info"]);

type SessionTree = ReturnType<SessionManager["getTree"]>;
type SessionBranch = ReturnType<SessionManager["getBranch"]>;
type AgentContext = ReturnType<SessionManager["buildSessionContext"]>;

export interface SessionReadSnapshot {
  readonly path: string;
  readonly fileMtimeMs: number;
  readonly fileCtimeMs: number;
  readonly fileSize: number;
  readonly fileDev: number;
  readonly fileIno: number;
  readonly manager: SessionManager;
  readonly entries: SessionEntry[];
  readonly header: SessionHeader | null;
  readonly leafId: string | null;
  readonly name?: string;
  tree?: SessionTree;
  branch?: SessionBranch;
  agentContext?: AgentContext;
}

interface CachedSessionRead {
  snapshot: SessionReadSnapshot;
  parsed: ParsedSessionFile;
  estimatedBytes: number;
  lastUsedAt: number;
  oversized?: boolean;
  expiresAt?: number;
}

declare global {
  var __piSessionReadCache: Map<string, CachedSessionRead> | undefined;
  var __piSessionReadInFlight: Map<string, Promise<SessionReadSnapshot>> | undefined;
  var __piSessionReadAsyncBytes: number | undefined;
  var __piSessionReadCacheExpiryTimer: ReturnType<typeof setTimeout> | undefined;
}

const MAX_CACHE_ENTRIES = 4;
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_CACHED_FILE_BYTES = 64 * 1024 * 1024;
/**
 * Sessions above the normal 128 MiB resident cache budget still receive burst
 * requests during open, scrolling, process expansion, metadata/cost reads, and
 * streaming appends. Keep at most one active oversized session cached with an
 * idle TTL so concurrent/follow-up reads reuse its parsed snapshot and
 * incremental prefix without permanently retaining hundreds of megabytes.
 */
const MAX_OVERSIZED_CACHED_FILE_BYTES = 512 * 1024 * 1024;
export const OVERSIZED_SESSION_CACHE_TTL_MS = 60_000;

function cache(): Map<string, CachedSessionRead> {
  globalThis.__piSessionReadCache ??= new Map();
  return globalThis.__piSessionReadCache;
}

function scheduleOversizedExpiry(): void {
  if (globalThis.__piSessionReadCacheExpiryTimer !== undefined) {
    clearTimeout(globalThis.__piSessionReadCacheExpiryTimer);
    globalThis.__piSessionReadCacheExpiryTimer = undefined;
  }
  const map = globalThis.__piSessionReadCache;
  if (!map || map.size === 0) return;
  let earliest = Infinity;
  for (const entry of map.values()) {
    if (entry.expiresAt !== undefined && entry.expiresAt < earliest) {
      earliest = entry.expiresAt;
    }
  }
  if (!Number.isFinite(earliest)) return;
  const timer = setTimeout(() => {
    pruneExpiredSessionReadCache();
  }, Math.max(1, earliest - Date.now()));
  (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  globalThis.__piSessionReadCacheExpiryTimer = timer;
}

/** Evict idle oversized snapshots whose TTL has elapsed. */
export function pruneExpiredSessionReadCache(now = Date.now()): number {
  const map = globalThis.__piSessionReadCache;
  if (!map) {
    scheduleOversizedExpiry();
    return 0;
  }
  let removed = 0;
  for (const [key, entry] of map) {
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
      map.delete(key);
      removed += 1;
    }
  }
  scheduleOversizedExpiry();
  return removed;
}

function sessionName(entries: readonly SessionEntry[]): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "session_info") continue;
    return entry.name?.trim() || undefined;
  }
  return undefined;
}

function normalEstimatedCacheBytes(map: Map<string, CachedSessionRead>): number {
  let total = 0;
  for (const entry of map.values()) {
    if (!entry.oversized) total += entry.estimatedBytes;
  }
  return total;
}

function evictOldest(map: Map<string, CachedSessionRead>, predicate?: (entry: CachedSessionRead) => boolean): boolean {
  let oldestKey: string | undefined;
  let oldestAt = Infinity;
  for (const [key, entry] of map) {
    if (predicate && !predicate(entry)) continue;
    if (entry.lastUsedAt < oldestAt) {
      oldestKey = key;
      oldestAt = entry.lastUsedAt;
    }
  }
  if (!oldestKey) return false;
  map.delete(oldestKey);
  return true;
}

function cacheSnapshot(key: string, snapshot: SessionReadSnapshot, parsed: ParsedSessionFile): void {
  const estimatedBytes = Math.max(1024, snapshot.fileSize * 3);
  const oversized = snapshot.fileSize > MAX_CACHED_FILE_BYTES || estimatedBytes > MAX_CACHE_BYTES;
  if (oversized && snapshot.fileSize > MAX_OVERSIZED_CACHED_FILE_BYTES) return;

  const map = cache();
  const now = Date.now();
  if (oversized) {
    for (const [existingKey, existing] of map) {
      if (existing.oversized) map.delete(existingKey);
    }
    map.set(key, {
      snapshot,
      parsed,
      estimatedBytes,
      lastUsedAt: now,
      oversized: true,
      expiresAt: now + OVERSIZED_SESSION_CACHE_TTL_MS,
    });
    while (map.size > MAX_CACHE_ENTRIES) {
      if (!evictOldest(map, (entry) => !entry.oversized)) break;
    }
    scheduleOversizedExpiry();
    return;
  }

  map.set(key, { snapshot, parsed, estimatedBytes, lastUsedAt: now });
  while (normalEstimatedCacheBytes(map) > MAX_CACHE_BYTES) {
    if (!evictOldest(map, (entry) => !entry.oversized)) break;
  }
  while (map.size > MAX_CACHE_ENTRIES) {
    if (!evictOldest(map)) break;
  }
  scheduleOversizedExpiry();
}

/**
 * When the SDK's physical leafId points to a pure metadata entry (e.g. a
 * `plan-mode-state` custom entry appended by an extension during idle
 * shutdown), the conversation's main line should instead follow the sibling
 * branch that contains real dialogue content.
 *
 * This corrects the stale-leaf fork caused by a zombie SDK instance writing
 * internal state after the actual conversation ended on a different runtime.
 *
 * Algorithm:
 *  1. If leafId is null or points to a conversation entry, return as-is.
 *  2. Walk up the metadata-only chain to find the fork point (the parent
 *     that has children with real conversation content).
 *  3. Among the fork point's children, keep the branch that carries the
 *     timeline-latest real conversation content, including the metadata entries
 *     appended after that conversation tip (recap results, session_info,
 *     plan-mode state), which belong to that branch.
 *  4. Return that leaf's id.
 *
 * Every branch-derived read (user questions, recap, todos, compaction, cost)
 * then answers from the same line the transcript already renders.
 */
export function resolveEffectiveLeafId(
  rawLeafId: string | null,
  entries: readonly SessionEntry[],
): string | null {
  if (!rawLeafId || entries.length === 0) return rawLeafId;

  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  const leafEntry = byId.get(rawLeafId);
  if (!leafEntry) return rawLeafId;

  // If the leaf is a real conversation entry, nothing to correct.
  if (!METADATA_ONLY_ENTRY_TYPES.has(leafEntry.type)) return rawLeafId;

  // Build a children index for the entries we'll need.
  const childrenOf = new Map<string | null, SessionEntry[]>();
  for (const entry of entries) {
    const siblings = childrenOf.get(entry.parentId);
    if (siblings) siblings.push(entry);
    else childrenOf.set(entry.parentId, [entry]);
  }

  // Walk up from the metadata leaf to find the fork point — the closest
  // ancestor whose children include at least one non-metadata branch.
  let current: SessionEntry | undefined = leafEntry;
  const visited = new Set<string>();
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    const parentId: string | null = current.parentId;
    const siblings = childrenOf.get(parentId);
    if (!siblings || siblings.length <= 1) {
      // No fork here; keep walking up.
      current = parentId ? byId.get(parentId) : undefined;
      continue;
    }

    // The physical leaf may be a legitimate metadata entry appended after the
    // selected branch's latest message, not a stale offshoot. Compare the
    // current branch with its siblings by their latest real conversation time;
    // otherwise an older abandoned branch can resurrect simply because a
    // session_info or extension record was appended to it later.
    let best = findConversationBranchLeaf(current, childrenOf, false, Number.NEGATIVE_INFINITY);
    for (const sibling of siblings) {
      if (sibling.id === current.id) continue;
      const candidate = findConversationBranchLeaf(sibling, childrenOf, false, Number.NEGATIVE_INFINITY);
      if (!candidate) continue;
      if (!best || candidate.conversationAt > best.conversationAt) best = candidate;
    }
    if (best) return best.leafId;

    // No sibling has conversation content; keep walking up.
    current = parentId ? byId.get(parentId) : undefined;
  }

  // No better leaf found; return the original.
  return rawLeafId;
}

/**
 * Starting from `entry`, walk down to the deepest leaf of a subtree that
 * carries conversation content, preferring the timeline-latest path.
 *
 * The returned leaf may itself be a metadata entry: entries appended after a
 * conversation tip (recap result, session_info, plan-mode state) are part of
 * that branch, and dropping them would hide the branch's recap and todo
 * snapshot from every branch-derived read. A subtree with no conversation
 * entry anywhere on the path is rejected, so a metadata-only offshoot never
 * wins.
 *
 * `conversationAt` is the timestamp of the deepest conversation entry on the
 * chosen path, so callers can order candidate branches by real dialogue rather
 * than by how recently some side branch received metadata.
 */
interface ConversationBranchLeaf {
  leafId: string;
  conversationAt: number;
}

function findConversationBranchLeaf(
  entry: SessionEntry,
  childrenOf: Map<string | null, SessionEntry[]>,
  conversationSeen: boolean,
  conversationAt = Number.NEGATIVE_INFINITY,
): ConversationBranchLeaf | null {
  const pending = [{ entry, conversationSeen, conversationAt }];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (visited.has(current.entry.id)) continue;
    visited.add(current.entry.id);
    const isConversation = CONVERSATION_ENTRY_TYPES.has(current.entry.type);
    const carriesConversation = current.conversationSeen || isConversation;
    const timestamp = Date.parse(current.entry.timestamp);
    const nextConversationAt = isConversation && Number.isFinite(timestamp) ? timestamp : current.conversationAt;
    const children = childrenOf.get(current.entry.id);
    if (!children || children.length === 0) {
      if (carriesConversation) return { leafId: current.entry.id, conversationAt: nextConversationAt };
      continue;
    }
    // Explicit depth-first traversal preserves the latest-child-first ordering at any depth.
    const sorted = [...children].sort((a, b) => {
      const ta = Date.parse(a.timestamp);
      const tb = Date.parse(b.timestamp);
      return Number.isFinite(ta) && Number.isFinite(tb) ? tb - ta : 0;
    });
    for (let index = sorted.length - 1; index >= 0; index -= 1) {
      pending.push({ entry: sorted[index], conversationSeen: carriesConversation, conversationAt: nextConversationAt });
    }
  }
  return null;
}

type SdkFileEntry = NonNullable<Parameters<typeof SessionManager.inMemory>[2]>[number];

interface ParsedSessionFile {
  records: SdkFileEntry[];
  // Only newline-terminated records belong to the reusable prefix. A valid
  // unterminated last record is visible but must be reparsed on the next change.
  completeRecords: number;
  offset: number;
  prefixSha256: string;
  consumedSha256: string;
  incremental: boolean;
}

const READ_SYNC_CHUNK_BYTES = 64 * 1024;
const READ_ASYNC_CHUNK_BYTES = 1024 * 1024;

function parseSessionFile(fd: number, size: number, previous?: ParsedSessionFile): ParsedSessionFile {
  const buffer = Buffer.allocUnsafe(READ_SYNC_CHUNK_BYTES);
  let hash = createHash("sha256");
  let offset = 0;
  let records: SdkFileEntry[] = [];
  if (previous?.incremental && previous.offset <= size) {
    // inode identity does not prove append-only: an external editor can rewrite
    // the prefix and grow the same file. Verify bytes, not just size/mtime.
    while (offset < previous.offset) {
      const count = readSync(fd, buffer, 0, Math.min(buffer.length, previous.offset - offset), offset);
      if (!count) throw new Error("Session file truncated while reading");
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    if (hash.copy().digest("hex") === previous.prefixSha256) {
      records = previous.records.slice(0, previous.completeRecords);
    } else {
      offset = 0;
      hash = createHash("sha256");
    }
  }
  let completeOffset = offset;
  let completeRecords = records.length;
  // Hash only newline-terminated bytes immediately and hold bytes after the
  // last newline in `trailing`, so `prefixSha256` needs at most one `hash.copy()`
  // at EOF instead of copying the digest state on every 64 KiB read chunk.
  let trailing: Buffer[] = [];
  const appendLine = (line: string): void => {
    if (!line.length) return;
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value) || !("type" in value)) return;
      // SAFETY: the SDK normalizes persisted records in memory below.
      records.push(value as SdkFileEntry);
    } catch {
      // Match SDK recovery without repairing malformed or unfinished rows.
    }
  };
  const decoder = new StringDecoder("utf8");
  let pending: string[] = [];
  while (offset < size) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) throw new Error("Session file truncated while reading");
    const chunk = buffer.subarray(0, count);
    const text = decoder.write(chunk);
    let start = 0;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
      if (pending.length === 0) {
        appendLine(text.slice(start, newline));
      } else {
        pending.push(text.slice(start, newline));
        appendLine(pending.join(""));
        pending = [];
      }
      start = newline + 1;
    }
    if (start < text.length) pending.push(text.slice(start));
    const completeBytes = chunk.lastIndexOf(10) + 1;
    if (completeBytes > 0) {
      for (const previousChunk of trailing) hash.update(previousChunk);
      trailing = [];
      hash.update(chunk.subarray(0, completeBytes));
      completeOffset = offset + completeBytes;
      completeRecords = records.length;
      if (completeBytes < count) trailing.push(Buffer.from(chunk.subarray(completeBytes)));
    } else {
      trailing.push(Buffer.from(chunk));
    }
    offset += count;
  }
  const tail = decoder.end();
  if (pending.length === 0) {
    appendLine(tail);
  } else {
    if (tail.length) pending.push(tail);
    appendLine(pending.join(""));
  }
  const header = records[0];
  if (!header || header.type !== "session" || typeof header.id !== "string") throw new Error("Invalid session header");
  let prefixSha256: string;
  let consumedSha256: string;
  if (trailing.length === 0) {
    prefixSha256 = hash.digest("hex");
    consumedSha256 = prefixSha256;
  } else {
    prefixSha256 = hash.copy().digest("hex");
    for (const previousChunk of trailing) hash.update(previousChunk);
    consumedSha256 = hash.digest("hex");
  }
  return {
    records, completeRecords, offset: completeOffset, prefixSha256, consumedSha256,
    // SDK migration mutates legacy records (v1 also assigns ids); never mix
    // already-normalized entries with newly appended legacy rows.
    incremental: header.version === 3,
  };
}

const MIN_BULK_STRING_LENGTH = 32 * 1024;
const BULK_STRING_MARKER = '"\\u0000"';

function asSessionRow(value: unknown): SdkFileEntry | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("type" in value)) return undefined;
  // SAFETY: the SDK normalizes persisted records in memory below.
  return value as SdkFileEntry;
}

function parseSessionRow(line: string): SdkFileEntry | undefined {
  try { return asSessionRow(JSON.parse(line)); }
  catch { return undefined; } // Match SDK recovery without repairing malformed rows.
}

// Parse the envelope and leave a large literal in the captured bytes until a
// caller actually reads it. There is no later file read or live path lookup.
function parseDeferredSessionRow(line: Buffer): SdkFileEntry | undefined {
  const field = /"(?:text|thinking|data|content)"[ \t\r]*:[ \t\r]*"/u.exec(line.toString("latin1", 0, 1024));
  if (!field) return undefined;
  const start = field.index + field[0].length;
  const end = line.indexOf(0x22, start);
  if (end - start < MIN_BULK_STRING_LENGTH) return undefined;
  const content = line.subarray(start, end);
  if (content.includes(0x5c)) return undefined;
  // Raw control bytes are invalid in JSON strings, even if the envelope parses.
  for (let byte = 0; byte < 0x20; byte++) if (content.includes(byte)) return undefined;
  const before = line.toString("utf8", 0, start - 1);
  const after = line.toString("utf8", end + 1);
  if (before.includes(BULK_STRING_MARKER) || after.includes(BULK_STRING_MARKER)) return undefined;
  let slot: { target: Record<string, unknown>; key: string } | undefined;
  const value: unknown = JSON.parse(before + BULK_STRING_MARKER + after, function (
    this: Record<string, unknown>, key: string, decoded: unknown, context?: { source?: string },
  ) {
    if (context?.source === BULK_STRING_MARKER) slot = { target: this, key };
    return decoded;
  });
  if (slot) {
    const { target, key } = slot;
    const store = (payload: unknown) => {
      Object.defineProperty(target, key, { value: payload, enumerable: true, configurable: true, writable: true });
      return payload;
    };
    Object.defineProperty(target, key, { enumerable: true, configurable: true, get: () => store(content.toString("utf8")), set: store });
  }
  return asSessionRow(value);
}

async function parseColdLargeSessionFile(fd: FileHandle, size: number): Promise<ParsedSessionFile> {
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await fd.read(bytes, offset, Math.min(8 * READ_ASYNC_CHUNK_BYTES, size - offset), offset);
    if (!bytesRead) throw new Error("Session file truncated while reading");
    if (typeof globalThis.__piSessionReadAsyncBytes === "number") globalThis.__piSessionReadAsyncBytes += bytesRead;
    offset += bytesRead;
  }
  const records: SdkFileEntry[] = [];
  const append = (line: Buffer) => {
    let record: SdkFileEntry | undefined;
    if (line.length >= MIN_BULK_STRING_LENGTH) {
      try { record = parseDeferredSessionRow(line); }
      catch { /* The canonical parser also handles envelopes too deep for a reviver. */ }
    }
    record ??= parseSessionRow(line.toString("utf8"));
    if (record) records.push(record);
  };
  let offset = 0;
  for (let newline = bytes.indexOf(10); newline !== -1; newline = bytes.indexOf(10, offset)) {
    if (newline > offset) append(bytes.subarray(offset, newline));
    offset = newline + 1;
  }
  const completeRecords = records.length;
  if (offset < size) append(bytes.subarray(offset));
  const header = records[0];
  if (!header || header.type !== "session" || typeof header.id !== "string") throw new Error("Invalid session header");
  // An unchanged descriptor needs no digest during the read. On a change,
  // verify against these captured bytes, not a second view of the old path.
  let prefixSha256: string | undefined;
  let consumedSha256: string | undefined;
  const digestPrefix = () => prefixSha256 ??= createHash("sha256").update(bytes.subarray(0, offset)).digest("hex");
  return {
    records, completeRecords, offset, incremental: header.version === 3,
    get prefixSha256() { return digestPrefix(); },
    get consumedSha256() {
      return consumedSha256 ??= offset === size ? digestPrefix() : createHash("sha256").update(bytes).digest("hex");
    },
  };
}

async function parseSessionFileAsync(fd: FileHandle, size: number, previous?: ParsedSessionFile): Promise<ParsedSessionFile> {
  if (!previous && size >= MAX_CACHED_FILE_BYTES && size <= MAX_OVERSIZED_CACHED_FILE_BYTES) {
    return parseColdLargeSessionFile(fd, size);
  }
  const buffer = Buffer.allocUnsafe(READ_ASYNC_CHUNK_BYTES);
  let hash = createHash("sha256");
  let offset = 0;
  let records: SdkFileEntry[] = [];
  if (previous?.incremental && previous.offset <= size) {
    while (offset < previous.offset) {
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, previous.offset - offset), offset);
      if (!bytesRead) throw new Error("Session file truncated while reading");
      if (typeof globalThis.__piSessionReadAsyncBytes === "number") globalThis.__piSessionReadAsyncBytes += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (hash.copy().digest("hex") === previous.prefixSha256) {
      records = previous.records.slice(0, previous.completeRecords);
    } else {
      offset = 0;
      hash = createHash("sha256");
    }
  }
  let completeOffset = offset;
  let completeRecords = records.length;
  let trailing: Buffer[] = [];
  const decoder = new StringDecoder("utf8");
  let pending: string[] = [];
  const appendLine = (line: string): void => {
    if (!line.length) return;
    const value = parseSessionRow(line);
    if (value) records.push(value);
  };
  while (offset < size) {
    const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) throw new Error("Session file truncated while reading");
    if (typeof globalThis.__piSessionReadAsyncBytes === "number") globalThis.__piSessionReadAsyncBytes += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    const text = decoder.write(chunk);
    let start = 0;
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
      if (pending.length === 0) appendLine(text.slice(start, newline));
      else {
        pending.push(text.slice(start, newline));
        appendLine(pending.join(""));
        pending = [];
      }
      start = newline + 1;
    }
    if (start < text.length) pending.push(text.slice(start));
    const completeBytes = chunk.lastIndexOf(10) + 1;
    if (completeBytes > 0) {
      for (const previousChunk of trailing) hash.update(previousChunk);
      trailing = [];
      hash.update(chunk.subarray(0, completeBytes));
      completeOffset = offset + completeBytes;
      completeRecords = records.length;
      if (completeBytes < bytesRead) trailing.push(Buffer.from(chunk.subarray(completeBytes)));
    } else {
      trailing.push(Buffer.from(chunk));
    }
    offset += bytesRead;
  }
  const tail = decoder.end();
  if (pending.length === 0) appendLine(tail);
  else {
    if (tail.length) pending.push(tail);
    appendLine(pending.join(""));
  }
  const header = records[0];
  if (!header || header.type !== "session" || typeof header.id !== "string") throw new Error("Invalid session header");
  let prefixSha256: string;
  let consumedSha256: string;
  if (trailing.length === 0) {
    prefixSha256 = hash.digest("hex");
    consumedSha256 = prefixSha256;
  } else {
    prefixSha256 = hash.copy().digest("hex");
    for (const previousChunk of trailing) hash.update(previousChunk);
    consumedSha256 = hash.digest("hex");
  }
  return {
    records, completeRecords, offset: completeOffset, prefixSha256, consumedSha256,
    incremental: header.version === 3,
  };
}

function matchesConsumedPrefix(fd: number, size: number, expectedSha256: string): boolean {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_SYNC_CHUNK_BYTES);
  for (let offset = 0; offset < size;) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!count) return false;
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  return hash.digest("hex") === expectedSha256;
}

async function matchesConsumedPrefixAsync(fd: FileHandle, size: number, expectedSha256: string): Promise<boolean> {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(READ_ASYNC_CHUNK_BYTES);
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) return false;
    hash.update(buffer.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex") === expectedSha256;
}

function containsConsumedRange(before: Stats, after: Stats): boolean {
  return before.dev === after.dev && before.ino === after.ino && after.size >= before.size;
}

/**
 * Share durable read models across detail, history, context and cost. On a
 * change, verify the old prefix and parse only the appended complete rows.
 * Reads never repair or migrate the source, nor mutate an earlier snapshot.
 */
export function getSessionReadSnapshot(filePath: string): SessionReadSnapshot {
  const path = resolve(filePath);
  const map = cache();
  pruneExpiredSessionReadCache();
  let file: Stats;
  try {
    file = statSync(path);
  } catch (error) {
    map.delete(path);
    scheduleOversizedExpiry();
    throw error;
  }
  const cached = map.get(path);
  if (cached && sameSnapshotVersion(cached.snapshot, file)) {
    const now = Date.now();
    cached.lastUsedAt = now;
    if (cached.oversized) {
      cached.expiresAt = now + OVERSIZED_SESSION_CACHE_TTL_MS;
      scheduleOversizedExpiry();
    }
    return cached.snapshot;
  }

  map.delete(path);
  scheduleOversizedExpiry();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const fd = openSync(path, "r");
    try {
      // Bind both metadata and bytes to the same open physical file, then
      // verify the consumed prefix without waiting for the writer to stop.
      const before = fstatSync(fd);
      const previous = cached && cached.snapshot.fileDev === before.dev
        && cached.snapshot.fileIno === before.ino && before.size >= cached.snapshot.fileSize
        ? cached.parsed : undefined;
      let parsed: ParsedSessionFile;
      try {
        parsed = parseSessionFile(fd, before.size, previous);
      } catch (error) {
        if (!sameFileVersion(before, fstatSync(fd))) continue;
        throw error;
      }
      const after = fstatSync(fd);
      const named = statSync(path);
      if (!sameFileVersion(before, after) || !sameFileVersion(before, named)) {
        if (!containsConsumedRange(before, after) || !containsConsumedRange(before, named)
          || !matchesConsumedPrefix(fd, before.size, parsed.consumedSha256)) continue;
        // Validation may itself overlap more appends. Only replacement or
        // truncation invalidates this verified, fixed-size prefix snapshot.
        if (!containsConsumedRange(before, fstatSync(fd)) || !containsConsumedRange(before, statSync(path))) continue;
      }
      const header = parsed.records[0] as SessionHeader;
      const manager = SessionManager.inMemory(header.cwd, undefined, parsed.records);
      // SAFETY: SDK and Reader mirror the persisted entry shape; their message unions differ.
      const entries = manager.getEntries() as unknown as SessionEntry[];
      const snapshot: SessionReadSnapshot = {
        path,
        fileMtimeMs: before.mtimeMs,
        fileCtimeMs: before.ctimeMs,
        fileSize: before.size,
        fileDev: before.dev,
        fileIno: before.ino,
        manager,
        entries,
        header: manager.getHeader() as SessionHeader | null,
        leafId: resolveEffectiveLeafId(manager.getLeafId(), entries),
        name: sessionName(entries),
      };
      cacheSnapshot(path, snapshot, parsed);
      return snapshot;
    } finally {
      closeSync(fd);
    }
  }
  throw new Error("Session file changed repeatedly while reading");
}

function asyncSessionReadInFlight(): Map<string, Promise<SessionReadSnapshot>> {
  globalThis.__piSessionReadInFlight ??= new Map();
  return globalThis.__piSessionReadInFlight;
}

async function loadSessionReadSnapshotAsync(path: string): Promise<SessionReadSnapshot> {
  const map = cache();
  pruneExpiredSessionReadCache();
  let file: Stats;
  try {
    file = await fsPromises.stat(path);
  } catch (error) {
    map.delete(path);
    scheduleOversizedExpiry();
    throw error;
  }
  const cached = map.get(path);
  if (cached && sameSnapshotVersion(cached.snapshot, file)) {
    const now = Date.now();
    cached.lastUsedAt = now;
    if (cached.oversized) {
      cached.expiresAt = now + OVERSIZED_SESSION_CACHE_TTL_MS;
      scheduleOversizedExpiry();
    }
    return cached.snapshot;
  }

  map.delete(path);
  scheduleOversizedExpiry();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const fd = await fsPromises.open(path, "r");
    try {
      const before = await fd.stat();
      const previous = cached && cached.snapshot.fileDev === before.dev
        && cached.snapshot.fileIno === before.ino && before.size >= cached.snapshot.fileSize
        ? cached.parsed : undefined;
      let parsed: ParsedSessionFile;
      try {
        parsed = await parseSessionFileAsync(fd, before.size, previous);
      } catch (error) {
        if (!sameFileVersion(before, await fd.stat())) continue;
        throw error;
      }
      const after = await fd.stat();
      const named = await fsPromises.stat(path);
      if (!sameFileVersion(before, after) || !sameFileVersion(before, named)) {
        if (!containsConsumedRange(before, after) || !containsConsumedRange(before, named)
          || !await matchesConsumedPrefixAsync(fd, before.size, parsed.consumedSha256)) continue;
        if (!containsConsumedRange(before, await fd.stat()) || !containsConsumedRange(before, await fsPromises.stat(path))) continue;
      }
      const header = parsed.records[0] as SessionHeader;
      const manager = SessionManager.inMemory(header.cwd, undefined, parsed.records);
      // SAFETY: SDK and Reader mirror the persisted entry shape; their message unions differ.
      const entries = manager.getEntries() as unknown as SessionEntry[];
      const snapshot: SessionReadSnapshot = {
        path,
        fileMtimeMs: before.mtimeMs,
        fileCtimeMs: before.ctimeMs,
        fileSize: before.size,
        fileDev: before.dev,
        fileIno: before.ino,
        manager,
        entries,
        header: manager.getHeader() as SessionHeader | null,
        leafId: resolveEffectiveLeafId(manager.getLeafId(), entries),
        name: sessionName(entries),
      };
      cacheSnapshot(path, snapshot, parsed);
      return snapshot;
    } finally {
      await fd.close();
    }
  }
  throw new Error("Session file changed repeatedly while reading");
}

/** Async counterpart for secondary metadata/state reads; it shares the same snapshot cache. */
export function getSessionReadSnapshotAsync(filePath: string): Promise<SessionReadSnapshot> {
  const path = resolve(filePath);
  const inFlight = asyncSessionReadInFlight();
  const existing = inFlight.get(path);
  if (existing) return existing;
  const promise = loadSessionReadSnapshotAsync(path);
  inFlight.set(path, promise);
  void promise.finally(() => {
    if (inFlight.get(path) === promise) inFlight.delete(path);
  }).catch(() => {});
  return promise;
}

/** Read one entry without populating an oversized snapshot on a cold request. */
export async function getSessionReadEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  if (/^[A-Za-z0-9_-]{1,128}$/u.test(entryId)) {
    let found: SessionEntry | undefined;
    let compatible = true;
    const scanned = await scanSessionRows(filePath, entryId, (record) => {
      if (record.type === "session" || record.id !== entryId) return false;
      compatible = typeof record.type === "string";
      if (compatible) {
        // SAFETY: SDK and Reader share the unmodified v3 entry wire shape.
        found = record as unknown as SessionEntry;
      }
      return true;
    });
    if (scanned && compatible) return found;
  }
  return (await getSessionReadSnapshotAsync(filePath)).entries.find((entry) => entry.id === entryId);
}

/** Startup recovery needs custom entries, not a parsed transcript. Preserve their file order. */
export async function getSessionReadCustomEntries(filePath: string, customType: string): Promise<SessionEntry[]> {
  const matches: SessionEntry[] = [];
  const scanned = await scanSessionRows(filePath, customType, (record) => {
    if (record.type === "custom" && record.customType === customType) {
      // SAFETY: SDK and Reader share the v3 custom-entry wire shape; its payload stays opaque here.
      const entry = record as unknown as SessionEntry;
      matches.push(entry);
    }
    return false;
  }, true);
  if (scanned) return matches;
  return (await getSessionReadSnapshotAsync(filePath)).entries.filter((record) => record.type === "custom" && record.customType === customType);
}

// Warm snapshots, small foreground reads, legacy migration and concurrent rewrites retain the SDK reader.
async function scanSessionRows(
  filePath: string, token: string, visit: (record: SdkFileEntry) => boolean, joinSnapshot = false,
): Promise<boolean> {
  const path = resolve(filePath);
  const file = await fsPromises.stat(path);
  const hasSnapshot = () => {
    const snapshot = cache().get(path)?.snapshot;
    return asyncSessionReadInFlight().has(path) || (snapshot !== undefined && sameSnapshotVersion(snapshot, file));
  };
  if (!file.isFile() || (!joinSnapshot && file.size <= MAX_CACHED_FILE_BYTES) || hasSnapshot()) return false;
  const handle = await fsPromises.open(path, "r");
  try {
    const before = await handle.stat();
    return sameFileVersion(file, before) && await visitV3Rows(handle, before.size, token, visit, joinSnapshot ? hasSnapshot : undefined)
      && sameFileVersion(before, await handle.stat()) && sameFileVersion(before, await fsPromises.stat(path));
  } finally {
    await handle.close();
  }
}

async function visitV3Rows(
  handle: FileHandle, size: number, token: string, visit: (record: SdkFileEntry) => boolean,
  canReuseSnapshot?: () => boolean,
): Promise<boolean> {
  const buffer = Buffer.allocUnsafe(READ_ASYNC_CHUNK_BYTES);
  const literal = Buffer.from(JSON.stringify(token));
  const unicodeEscape = Buffer.from("\\u");
  let offset = 0;
  let headerSeen = false;
  let pending: Buffer[] = [];
  let pendingLength = 0;
  const yieldToForeground = canReuseSnapshot ? createForegroundHttpYield() : undefined;
  const visitLine = (line: Buffer): "continue" | "found" | "fallback" => {
    if (headerSeen && !line.includes(literal) && !line.includes(unicodeEscape)) return "continue";
    let record: SdkFileEntry;
    try { record = JSON.parse(line.toString("utf8")); }
    catch { return headerSeen ? "continue" : "fallback"; }
    if (!headerSeen) {
      if (record?.type !== "session" || record.version !== 3 || typeof record.id !== "string") return "fallback";
      headerSeen = true;
    } else if (record && typeof record === "object" && !Array.isArray(record) && visit(record)) {
      return "found";
    }
    return "continue";
  };
  while (offset < size) {
    // If a foreground read starts, let recovery join it instead of scanning the same bytes twice.
    if (canReuseSnapshot?.()) return false;
    if (yieldToForeground) await yieldToForeground();
    if (canReuseSnapshot?.()) return false;
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) return false;
    if (typeof globalThis.__piSessionReadAsyncBytes === "number") globalThis.__piSessionReadAsyncBytes += bytesRead;
    offset += bytesRead;
    const chunk = buffer.subarray(0, bytesRead);
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, end);
      const line = pending.length ? Buffer.concat([...pending, piece], pendingLength + piece.length) : piece;
      pending = [];
      pendingLength = 0;
      start = end + 1;
      const result = visitLine(line);
      if (result !== "continue") return result === "found";
    }
    if (start < bytesRead) {
      const remainder = chunk.subarray(start);
      pending.push(Buffer.from(remainder));
      pendingLength += remainder.length;
      if (pendingLength > MAX_CACHED_FILE_BYTES) return false;
    }
  }
  if (pending.length) {
    const result = visitLine(pending.length === 1 ? pending[0] : Buffer.concat(pending, pendingLength));
    if (result !== "continue") return result === "found";
  }
  return headerSeen;
}

function sameSnapshotVersion(snapshot: SessionReadSnapshot, file: Stats): boolean {
  return snapshot.fileSize === file.size
    && snapshot.fileMtimeMs === file.mtimeMs
    && snapshot.fileCtimeMs === file.ctimeMs
    && snapshot.fileDev === file.dev
    && snapshot.fileIno === file.ino;
}

function sameFileVersion(before: Stats, after: Stats): boolean {
  return before.size === after.size
    && before.mtimeMs === after.mtimeMs
    && before.ctimeMs === after.ctimeMs
    && before.dev === after.dev
    && before.ino === after.ino;
}

export function getSessionReadTree(snapshot: SessionReadSnapshot): SessionTree {
  snapshot.tree ??= snapshot.manager.getTree();
  return snapshot.tree;
}

export function getSessionReadBranch(snapshot: SessionReadSnapshot): SessionBranch {
  // Every branch-derived read (user questions, recap, todos, compaction, cost)
  // must share one definition of "current branch": the snapshot's resolved
  // leaf. Falling back to the manager's physical leaf would answer from a
  // metadata-only side branch (plan-mode state, side session, zombie SDK
  // state) while the transcript already renders the resolved main line.
  snapshot.branch ??= snapshot.leafId === null
    ? []
    : snapshot.manager.getBranch(snapshot.leafId);
  return snapshot.branch;
}

export function getSessionReadAgentContext(snapshot: SessionReadSnapshot): AgentContext {
  // Same single source as getSessionReadBranch: build from the resolved leaf
  // instead of the manager's internal pointer.
  snapshot.agentContext ??= piBuildSessionContext(snapshot.entries as never, snapshot.leafId);
  return snapshot.agentContext;
}

/** Explicit content/path invalidation. Omit the path only for a full reset. */
export function invalidateSessionReadCache(filePath?: string): void {
  if (filePath === undefined) globalThis.__piSessionReadCache?.clear();
  else if (filePath) globalThis.__piSessionReadCache?.delete(resolve(filePath));
  invalidateSessionTailReadCache(filePath);
  scheduleOversizedExpiry();
}
