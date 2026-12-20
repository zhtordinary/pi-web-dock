import { closeSync, fstatSync, openSync, readSync, statSync, type Stats } from "node:fs";
import { open as openAsync, stat as statAsync, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { resolve } from "node:path";
import type { SessionEntry, SessionHeader } from "./types";

/**
 * A bounded, read-only view of the end of a session JSONL file.
 *
 * This is intentionally separate from SessionReadSnapshot. A tail view is
 * suitable for the first history window and activity metadata, but it must
 * never be passed to code that needs the complete branch/tree projection.
 */
export interface SessionTailRead {
  readonly path: string;
  readonly fileMtimeMs: number;
  readonly fileCtimeMs: number;
  readonly fileSize: number;
  readonly fileDev: number;
  readonly fileIno: number;
  readonly header: SessionHeader;
  readonly entries: SessionEntry[];
  /** Whether the bounded read includes every entry in the file. */
  readonly coversEntireFile: boolean;
  /** The last complete entry before the bounded tail, when it is available. */
  readonly beforeEntryId: string | null;
  /** The physically latest parsed entry in the tail. */
  readonly rawLeafId: string | null;
  /** The leaf selected from the full metadata-only branch scan. */
  readonly effectiveLeafId: string | null;
  readonly historyMetadata: boolean;
  /** Physical JSONL record ordinal of entries[0], including the session header. */
  readonly physicalOrdinalBase: number;
  /** First user entry from the bounded prefix scan; unknown means unsafe to use. */
  readonly firstUserEntryId: string | null;
  readonly firstUserEntryKnown: boolean;
  readonly nodeCount: number;
  readonly totalMessages: number;
  readonly displayInputs: ReadonlyMap<string, string>;
  readonly clientMessageIds: ReadonlyMap<string, string>;
  readonly readBytes: number;
  readonly parsedRows: number;
}

interface TailCacheEntry {
  value: SessionTailRead;
  expiresAt: number;
  lastUsedAt: number;
  oversized: boolean;
}

declare global {
  var __piSessionTailCache: Map<string, TailCacheEntry> | undefined;
  var __piSessionTailCacheExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  var __piSessionTailHistoryInFlight: Map<string, Promise<SessionTailRead>> | undefined;
}

/** Keep the tail view well below the existing single oversized snapshot slot. */
export const TAIL_SESSION_CACHE_TTL_MS = 60_000;
const TAIL_TARGET_BYTES = 16 * 1024 * 1024;
const TAIL_MAX_LINE_BYTES = 128 * 1024 * 1024;
const TAIL_MAX_READ_BYTES = TAIL_TARGET_BYTES + TAIL_MAX_LINE_BYTES;
const HEADER_MAX_BYTES = 64 * 1024;
const BACKSCAN_CHUNK_BYTES = 64 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const TAIL_CACHE_MAX_NORMAL_ENTRIES = 4;
const TAIL_CACHE_MAX_NORMAL_FILE_BYTES = 64 * 1024 * 1024;

function tailCache(): Map<string, TailCacheEntry> {
  globalThis.__piSessionTailCache ??= new Map();
  return globalThis.__piSessionTailCache;
}

function cacheTailRead(path: string, value: SessionTailRead): void {
  const map = tailCache();
  const now = Date.now();
  const oversized = value.fileSize > TAIL_CACHE_MAX_NORMAL_FILE_BYTES;
  if (oversized) {
    // Keep at most one active oversized tail cached, and never let normal
    // session metadata reads evict it or let a summary-only tail replace a
    // history-metadata tail of the same file version.
    const existing = map.get(path);
    if (existing?.value.historyMetadata && !value.historyMetadata && existing.value.fileSize === value.fileSize
      && existing.value.fileMtimeMs === value.fileMtimeMs && existing.value.fileCtimeMs === value.fileCtimeMs
      && existing.value.fileDev === value.fileDev && existing.value.fileIno === value.fileIno) {
      return;
    }
    for (const [key, entry] of map) {
      if (entry.oversized && key !== path) map.delete(key);
    }
  } else {
    map.delete(path);
    let normalCount = 0;
    for (const entry of map.values()) {
      if (!entry.oversized) normalCount += 1;
    }
    while (normalCount >= TAIL_CACHE_MAX_NORMAL_ENTRIES) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [key, entry] of map) {
        if (!entry.oversized && entry.lastUsedAt < oldestAt) {
          oldestKey = key;
          oldestAt = entry.lastUsedAt;
        }
      }
      if (!oldestKey) break;
      map.delete(oldestKey);
      normalCount -= 1;
    }
  }
  map.set(path, { value, expiresAt: now + TAIL_SESSION_CACHE_TTL_MS, lastUsedAt: now, oversized });
  scheduleTailExpiry();
}

function scheduleTailExpiry(): void {
  if (globalThis.__piSessionTailCacheExpiryTimer !== undefined) {
    clearTimeout(globalThis.__piSessionTailCacheExpiryTimer);
    globalThis.__piSessionTailCacheExpiryTimer = undefined;
  }
  const map = globalThis.__piSessionTailCache;
  if (!map || map.size === 0) return;
  let earliest = Infinity;
  for (const entry of map.values()) earliest = Math.min(earliest, entry.expiresAt);
  const timer = setTimeout(() => {
    globalThis.__piSessionTailCacheExpiryTimer = undefined;
    pruneExpiredSessionTailReadCache();
  }, Math.max(1, earliest - Date.now()));
  (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
  globalThis.__piSessionTailCacheExpiryTimer = timer;
}

function sameFileVersion(left: Stats, right: Stats): boolean {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.dev === right.dev
    && left.ino === right.ino;
}

function readExact(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, buffer, offset, length - offset, position + offset);
    if (!count) throw new Error("Session file truncated while reading tail");
    offset += count;
  }
  return buffer;
}

interface AsyncReadCounter { bytes: number }

async function readExactAsync(file: FileHandle, length: number, position: number, counter?: AsyncReadCounter): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset);
    if (!bytesRead) throw new Error("Session file truncated while reading tail");
    if (counter) counter.bytes += bytesRead;
    offset += bytesRead;
  }
  return buffer;
}

async function findPreviousLineStartAsync(file: FileHandle, position: number, maxBytes: number, counter?: AsyncReadCounter): Promise<number | undefined> {
  let cursor = position;
  let scanned = 0;
  while (cursor > 0 && scanned < maxBytes) {
    const length = Math.min(BACKSCAN_CHUNK_BYTES, cursor, maxBytes - scanned);
    cursor -= length;
    const buffer = await readExactAsync(file, length, cursor, counter);
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      if (buffer[index] === 0x0a) return cursor + index + 1;
    }
    scanned += length;
  }
  return cursor === 0 ? 0 : undefined;
}

async function readHeaderAsync(file: FileHandle, fileSize: number, counter?: AsyncReadCounter): Promise<SessionHeader | null> {
  const length = Math.min(HEADER_MAX_BYTES, fileSize);
  if (length <= 0) return null;
  const bytes = await readExactAsync(file, length, 0, counter);
  const newline = bytes.indexOf(0x0a);
  if (newline < 0 && length >= HEADER_MAX_BYTES) return null;
  const line = bytes.subarray(0, newline < 0 ? bytes.length : newline).toString("utf8").trimEnd();
  if (!line) return null;
  try {
    const value = JSON.parse(line) as SessionHeader;
    return value?.type === "session" && typeof value.id === "string" ? value : null;
  } catch {
    return null;
  }
}

function findPreviousLineStart(fd: number, position: number, maxBytes: number): number | undefined {
  let cursor = position;
  let scanned = 0;
  while (cursor > 0 && scanned < maxBytes) {
    const length = Math.min(BACKSCAN_CHUNK_BYTES, cursor, maxBytes - scanned);
    cursor -= length;
    const buffer = readExact(fd, length, cursor);
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      if (buffer[index] === 0x0a) return cursor + index + 1;
    }
    scanned += length;
  }
  return cursor === 0 ? 0 : undefined;
}

function readHeader(fd: number, fileSize: number): SessionHeader | null {
  const length = Math.min(HEADER_MAX_BYTES, fileSize);
  if (length <= 0) return null;
  const bytes = readExact(fd, length, 0);
  const newline = bytes.indexOf(0x0a);
  if (newline < 0 && length >= HEADER_MAX_BYTES) return null;
  const line = bytes.subarray(0, newline < 0 ? bytes.length : newline).toString("utf8").trimEnd();
  if (!line) return null;
  try {
    const value = JSON.parse(line) as SessionHeader;
    return value?.type === "session" && typeof value.id === "string" ? value : null;
  } catch {
    return null;
  }
}

function parseLine(line: string): SessionEntry | null {
  const trimmed = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!trimmed.trim()) return null;
  try {
    const value = JSON.parse(trimmed) as SessionEntry;
    return value && typeof value === "object" && !Array.isArray(value) && typeof value.type === "string"
      ? value
      : null;
  } catch {
    return null;
  }
}

function parseRows(bytes: Buffer, startsAtBoundary: boolean): { entries: SessionEntry[]; parsedRows: number } {
  const decoder = new StringDecoder("utf8");
  const text = decoder.write(bytes) + decoder.end();
  const lines = text.split("\n");
  if (!startsAtBoundary) lines.shift();
  if (lines.at(-1) === "") lines.pop();
  const entries: SessionEntry[] = [];
  let parsedRows = 0;
  for (const line of lines) {
    const entry = parseLine(line);
    if (!entry) continue;
    parsedRows += 1;
    entries.push(entry);
  }
  return { entries, parsedRows };
}

interface TailMetadataEntry {
  id: string;
  parentId: string | null;
  type: string;
  role?: string;
  timestamp?: string;
  firstKeptEntryId?: string;
  summary?: string;
  customType?: string;
  display?: boolean;
  clientMessageId?: string;
  clientMessageTargetId?: string;
  displayInputTargetId?: string;
  displayInput?: string;
}

interface TailHistoryMetadata {
  physicalOrdinalBase: number;
  firstUserEntryId: string | null;
  effectiveLeafId: string | null;
  nodeCount: number;
  totalMessages: number;
  displayInputs: Map<string, string>;
  clientMessageIds: Map<string, string>;
  tailBytes: Buffer;
}

function isJsonWhitespaceByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function skipWsBytes(buf: Buffer, pos: number, end: number): number {
  while (pos < end && isJsonWhitespaceByte(buf[pos])) pos += 1;
  return pos;
}

function skipJsonStringBytes(buf: Buffer, pos: number, end: number): number {
  let quote = buf.indexOf(0x22, pos + 1);
  while (quote >= 0 && quote < end) {
    let slashes = 0;
    for (let cursor = quote - 1; cursor > pos && buf[cursor] === 0x5c; cursor -= 1) slashes += 1;
    if ((slashes & 1) === 0) return quote + 1;
    quote = buf.indexOf(0x22, quote + 1);
  }
  return -1;
}

function skipJsonValueBytes(buf: Buffer, pos: number, end: number): number {
  pos = skipWsBytes(buf, pos, end);
  if (pos >= end) return -1;
  const byte = buf[pos];
  if (byte === 0x22) return skipJsonStringBytes(buf, pos, end);
  if (byte === 0x7b || byte === 0x5b) {
    const open = byte;
    const close = open === 0x7b ? 0x7d : 0x5d;
    let depth = 1;
    pos += 1;
    let quote = buf.indexOf(0x22, pos);
    let opening = buf.indexOf(open, pos);
    let closing = buf.indexOf(close, pos);
    while (pos < end) {
      let next = end;
      if (quote >= 0 && quote < next) next = quote;
      if (opening >= 0 && opening < next) next = opening;
      if (closing >= 0 && closing < next) next = closing;
      if (next >= end) return -1;
      if (next === quote) {
        pos = skipJsonStringBytes(buf, next, end);
        if (pos < 0) return -1;
        quote = buf.indexOf(0x22, pos);
        if (opening >= 0 && opening < pos) opening = buf.indexOf(open, pos);
        if (closing >= 0 && closing < pos) closing = buf.indexOf(close, pos);
      } else if (next === opening) {
        depth += 1;
        pos = next + 1;
        opening = buf.indexOf(open, pos);
      } else {
        depth -= 1;
        pos = next + 1;
        if (depth === 0) return pos;
        closing = buf.indexOf(close, pos);
      }
    }
    return -1;
  }
  while (pos < end) {
    const current = buf[pos];
    if (current === 0x2c || current === 0x7d || current === 0x5d || isJsonWhitespaceByte(current)) break;
    pos += 1;
  }
  return pos;
}

function decodeJsonStringBytes(buf: Buffer, start: number, end: number): string | undefined {
  if (end - start < 2 || buf[start] !== 0x22 || buf[end - 1] !== 0x22) return undefined;
  const slash = buf.indexOf(0x5c, start + 1);
  if (slash < 0 || slash >= end - 1) return buf.subarray(start + 1, end - 1).toString("utf8");
  try {
    const parsed: unknown = JSON.parse(buf.subarray(start, end).toString("utf8"));
    return typeof parsed === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function equalsAscii(buf: Buffer, start: number, end: number, expected: string): boolean {
  if (end - start !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (buf[start + index] !== expected.charCodeAt(index)) return false;
  }
  return true;
}

function matchKeyName(buf: Buffer, keyStart: number, keyEnd: number): string | undefined {
  if (keyEnd - keyStart < 2 || buf[keyStart] !== 0x22 || buf[keyEnd - 1] !== 0x22) return undefined;
  const slash = buf.indexOf(0x5c, keyStart + 1);
  if (slash >= 0 && slash < keyEnd - 1) return decodeJsonStringBytes(buf, keyStart, keyEnd);
  const innerStart = keyStart + 1;
  const innerEnd = keyEnd - 1;
  switch (innerEnd - innerStart) {
    case 2: return equalsAscii(buf, innerStart, innerEnd, "id") ? "id" : undefined;
    case 4:
      if (equalsAscii(buf, innerStart, innerEnd, "type")) return "type";
      if (equalsAscii(buf, innerStart, innerEnd, "role")) return "role";
      if (equalsAscii(buf, innerStart, innerEnd, "data")) return "data";
      return undefined;
    case 5: return equalsAscii(buf, innerStart, innerEnd, "input") ? "input" : undefined;
    case 7:
      if (equalsAscii(buf, innerStart, innerEnd, "message")) return "message";
      if (equalsAscii(buf, innerStart, innerEnd, "summary")) return "summary";
      if (equalsAscii(buf, innerStart, innerEnd, "display")) return "display";
      if (equalsAscii(buf, innerStart, innerEnd, "entryId")) return "entryId";
      return undefined;
    case 8: return equalsAscii(buf, innerStart, innerEnd, "parentId") ? "parentId" : undefined;
    case 9: return equalsAscii(buf, innerStart, innerEnd, "timestamp") ? "timestamp" : undefined;
    case 10: return equalsAscii(buf, innerStart, innerEnd, "customType") ? "customType" : undefined;
    case 13: return equalsAscii(buf, innerStart, innerEnd, "targetEntryId") ? "targetEntryId" : undefined;
    case 15: return equalsAscii(buf, innerStart, innerEnd, "clientMessageId") ? "clientMessageId" : undefined;
    case 16: return equalsAscii(buf, innerStart, innerEnd, "firstKeptEntryId") ? "firstKeptEntryId" : undefined;
    default: return undefined;
  }
}

function scanNestedMessageRole(buf: Buffer, objStart: number, objEnd: number): string | undefined {
  let pos = skipWsBytes(buf, objStart + 1, objEnd);
  let role: string | undefined;
  while (pos < objEnd) {
    while (pos < objEnd && (isJsonWhitespaceByte(buf[pos]) || buf[pos] === 0x2c)) pos += 1;
    if (pos >= objEnd || buf[pos] === 0x7d) break;
    if (buf[pos] !== 0x22) break;
    const keyEnd = skipJsonStringBytes(buf, pos, objEnd);
    if (keyEnd < 0) break;
    const key = matchKeyName(buf, pos, keyEnd);
    pos = skipWsBytes(buf, keyEnd, objEnd);
    if (pos >= objEnd || buf[pos] !== 0x3a) break;
    pos = skipWsBytes(buf, pos + 1, objEnd);
    const valEnd = skipJsonValueBytes(buf, pos, objEnd);
    if (valEnd < 0) break;
    if (key === "role") role = decodeJsonStringBytes(buf, pos, valEnd);
    pos = valEnd;
  }
  return role;
}

function scanNestedDataFields(buf: Buffer, objStart: number, objEnd: number): {
  entryId?: string;
  clientMessageId?: string;
  targetEntryId?: string;
  input?: string;
} {
  let pos = skipWsBytes(buf, objStart + 1, objEnd);
  const out: { entryId?: string; clientMessageId?: string; targetEntryId?: string; input?: string } = {};
  while (pos < objEnd) {
    while (pos < objEnd && (isJsonWhitespaceByte(buf[pos]) || buf[pos] === 0x2c)) pos += 1;
    if (pos >= objEnd || buf[pos] === 0x7d) break;
    if (buf[pos] !== 0x22) break;
    const keyEnd = skipJsonStringBytes(buf, pos, objEnd);
    if (keyEnd < 0) break;
    const key = matchKeyName(buf, pos, keyEnd);
    pos = skipWsBytes(buf, keyEnd, objEnd);
    if (pos >= objEnd || buf[pos] !== 0x3a) break;
    pos = skipWsBytes(buf, pos + 1, objEnd);
    const valEnd = skipJsonValueBytes(buf, pos, objEnd);
    if (valEnd < 0) break;
    if (key === "entryId") out.entryId = decodeJsonStringBytes(buf, pos, valEnd);
    else if (key === "clientMessageId") out.clientMessageId = decodeJsonStringBytes(buf, pos, valEnd);
    else if (key === "targetEntryId") out.targetEntryId = decodeJsonStringBytes(buf, pos, valEnd);
    else if (key === "input") out.input = decodeJsonStringBytes(buf, pos, valEnd);
    pos = valEnd;
  }
  return out;
}

function scanMetadataBuffer(buf: Buffer, lineStart = 0, lineEnd = buf.length): TailMetadataEntry | null {
  let pos = skipWsBytes(buf, lineStart, lineEnd);
  let end = lineEnd;
  while (end > pos && isJsonWhitespaceByte(buf[end - 1])) end -= 1;
  if (pos >= end || buf[pos] !== 0x7b || buf[end - 1] !== 0x7d) return null;
  pos += 1;

  let id: string | undefined;
  let type: string | undefined;
  let parentId: string | null = null;
  let timestamp: string | undefined;
  let firstKeptEntryId: string | undefined;
  let summary: string | undefined;
  let customType: string | undefined;
  let display: boolean | undefined;
  let role: string | undefined;
  let dataRange: [number, number] | undefined;
  let dataFields: { entryId?: string; clientMessageId?: string; targetEntryId?: string; input?: string } | undefined;
  let closed = false;

  while (pos < end) {
    while (pos < end && (isJsonWhitespaceByte(buf[pos]) || buf[pos] === 0x2c)) pos += 1;
    if (pos >= end) break;
    if (buf[pos] === 0x7d) {
      closed = true;
      break;
    }
    if (buf[pos] !== 0x22) return null;
    const keyEnd = skipJsonStringBytes(buf, pos, end);
    if (keyEnd < 0) return null;
    const key = matchKeyName(buf, pos, keyEnd);
    pos = skipWsBytes(buf, keyEnd, end);
    if (pos >= end || buf[pos] !== 0x3a) return null;
    pos = skipWsBytes(buf, pos + 1, end);
    const valEnd = skipJsonValueBytes(buf, pos, end);
    if (valEnd < 0) return null;

    if (key !== undefined) {
      switch (key) {
        case "id": id = decodeJsonStringBytes(buf, pos, valEnd); break;
        case "type": type = decodeJsonStringBytes(buf, pos, valEnd); break;
        case "parentId": {
          parentId = buf[pos] === 0x22 ? decodeJsonStringBytes(buf, pos, valEnd) ?? null : null;
          break;
        }
        case "timestamp": timestamp = decodeJsonStringBytes(buf, pos, valEnd); break;
        case "firstKeptEntryId": firstKeptEntryId = decodeJsonStringBytes(buf, pos, valEnd); break;
        case "summary": summary = decodeJsonStringBytes(buf, pos, valEnd); break;
        case "customType": customType = decodeJsonStringBytes(buf, pos, valEnd); break;
        case "display": {
          let trimEnd = valEnd;
          while (trimEnd > pos && isJsonWhitespaceByte(buf[trimEnd - 1])) trimEnd -= 1;
          display = !equalsAscii(buf, pos, trimEnd, "false");
          break;
        }
        case "message":
          if (buf[pos] === 0x7b) role = scanNestedMessageRole(buf, pos, valEnd);
          break;
        case "data":
          if (buf[pos] === 0x7b) {
            if (customType === "pi-web:display-input" || customType === "pi-web:client-message") {
              dataFields = scanNestedDataFields(buf, pos, valEnd);
            } else if (customType === undefined) {
              dataRange = [pos, valEnd];
            }
          }
          break;
        default: break;
      }
    }
    pos = valEnd;
  }

  if (!closed || !id || !type) return null;
  if (!dataFields && dataRange && (customType === "pi-web:display-input" || customType === "pi-web:client-message")) {
    dataFields = scanNestedDataFields(buf, dataRange[0], dataRange[1]);
  }
  return {
    id, parentId, type,
    role,
    timestamp,
    firstKeptEntryId,
    summary,
    customType,
    display,
    clientMessageTargetId: dataFields?.entryId,
    clientMessageId: dataFields?.clientMessageId,
    displayInputTargetId: dataFields?.targetEntryId,
    displayInput: dataFields?.input,
  };
}

function metadataConversation(type: string): boolean {
  return type === "message" || type === "compaction" || type === "branch_summary";
}

function resolveMetadataLeaf(records: TailMetadataEntry[], rawLeafId: string | null): string | null {
  if (!rawLeafId) return null;
  const byId = new Map(records.map(entry => [entry.id, entry]));
  const leaf = byId.get(rawLeafId);
  if (!leaf || !["custom", "custom_message", "usage", "label", "context_edit", "session_info"].includes(leaf.type)) return rawLeafId;
  const children = new Map<string | null, TailMetadataEntry[]>();
  for (const entry of records) (children.get(entry.parentId) ?? (children.set(entry.parentId, []), children.get(entry.parentId)!)).push(entry);
  let current = leaf;
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    const siblings = children.get(current.parentId) ?? [];
    if (siblings.length > 1) {
      let best: { leafId: string; at: number } | null = null;
      for (const sibling of siblings) {
        const stack = [{ entry: sibling, seenConversation: false, at: Number.NEGATIVE_INFINITY }];
        const visited = new Set<string>();
        while (stack.length) {
          const item = stack.pop()!;
          if (visited.has(item.entry.id)) continue;
          visited.add(item.entry.id);
          const conversation = item.seenConversation || metadataConversation(item.entry.type);
          const parsed = item.entry.timestamp ? Date.parse(item.entry.timestamp) : NaN;
          const at = metadataConversation(item.entry.type) && Number.isFinite(parsed) ? parsed : item.at;
          const next = children.get(item.entry.id) ?? [];
          if (!next.length) {
            if (conversation && (!best || at > best.at)) best = { leafId: item.entry.id, at };
          } else for (const child of next) stack.push({ entry: child, seenConversation: conversation, at });
        }
      }
      if (best) return best.leafId;
    }
    current = current.parentId ? byId.get(current.parentId)! : undefined!;
  }
  return rawLeafId;
}

function finalizeHistoryMetadata(
  records: TailMetadataEntry[],
  tailBytes: Buffer,
  validOrdinal: number,
  physicalOrdinalBase: number | undefined,
): TailHistoryMetadata {
  const effectiveLeafId = resolveMetadataLeaf(records, records.at(-1)?.id ?? null);
  const byId = new Map(records.map(entry => [entry.id, entry]));
  const chain: TailMetadataEntry[] = [];
  const seen = new Set<string>();
  for (let current = effectiveLeafId ? byId.get(effectiveLeafId) : undefined; current && !seen.has(current.id); current = current.parentId ? byId.get(current.parentId) : undefined) {
    seen.add(current.id);
    chain.unshift(current);
  }
  const compactions = new Map<string, TailMetadataEntry[]>();
  const moved = new Set<string>();
  for (const entry of chain) if (entry.type === "compaction" && entry.firstKeptEntryId && byId.has(entry.firstKeptEntryId)) {
    (compactions.get(entry.firstKeptEntryId) ?? (compactions.set(entry.firstKeptEntryId, []), compactions.get(entry.firstKeptEntryId)!)).push(entry);
    moved.add(entry.id);
  }
  const ordered = chain.flatMap(entry => [...(compactions.get(entry.id) ?? []), ...(entry.type !== "compaction" || !moved.has(entry.id) ? [entry] : [])]);
  const visible = ordered.filter(entry => (entry.type === "message" && entry.role !== "system") || entry.type === "compaction" || (entry.type === "custom_message" && entry.display !== false) || (entry.type === "branch_summary" && Boolean(entry.summary)));
  const firstUserEntryId = visible.find(entry => entry.type === "message" && entry.role === "user")?.id ?? null;
  const nodeCount = visible.filter(entry => (entry.type === "message" && entry.role === "user") || entry.type === "compaction" || entry.type === "branch_summary").length || (visible.length ? 1 : 0);
  const displayInputs = new Map<string, string>();
  const clientMessageIds = new Map<string, string>();
  for (const entry of records) {
    if (entry.displayInputTargetId && entry.displayInput !== undefined) displayInputs.set(entry.displayInputTargetId, entry.displayInput);
    if (entry.clientMessageTargetId && entry.clientMessageId) clientMessageIds.set(entry.clientMessageTargetId, entry.clientMessageId);
  }
  return { physicalOrdinalBase: physicalOrdinalBase ?? Math.max(0, validOrdinal - 1), firstUserEntryId, effectiveLeafId, nodeCount, totalMessages: visible.length, displayInputs, clientMessageIds, tailBytes };
}

function scanHistoryMetadata(fd: number, fileSize: number, tailStart: number): TailHistoryMetadata {
  const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
  const lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let lineStart = 0;
  let validOrdinal = 0;
  let physicalOrdinalBase: number | undefined;
  const records: TailMetadataEntry[] = [];
  const tailChunks: Buffer[] = [];
  let tailBytesLength = 0;
  const processSlice = (bytes: Buffer, sliceStart: number, sliceEnd: number, start: number): void => {
    const record = scanMetadataBuffer(bytes, sliceStart, sliceEnd);
    if (!record) return;
    if (physicalOrdinalBase === undefined && start >= tailStart) physicalOrdinalBase = Math.max(0, validOrdinal - 1);
    records.push(record);
    validOrdinal += 1;
  };
  let offset = 0;
  while (offset < fileSize) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, fileSize - offset), offset);
    if (!count) throw new Error("Session file truncated while scanning metadata");
    const chunk = buffer.subarray(0, count);
    const overlapStart = Math.max(tailStart, offset);
    if (overlapStart < offset + count) {
      const addition = chunk.subarray(overlapStart - offset);
      tailChunks.push(Buffer.from(addition));
      tailBytesLength += addition.length;
    }
    let segmentStart = 0;
    for (let newline = chunk.indexOf(0x0a, segmentStart); newline >= 0; newline = chunk.indexOf(0x0a, segmentStart)) {
      if (lineChunks.length === 0) {
        if (newline > segmentStart) processSlice(chunk, segmentStart, newline, lineStart);
        lineStart += newline - segmentStart + 1;
      } else {
        if (newline > segmentStart) {
          lineChunks.push(Buffer.from(chunk.subarray(segmentStart, newline)));
          lineBytes += newline - segmentStart;
        }
        if (lineBytes > 0) {
          const line = Buffer.concat(lineChunks, lineBytes);
          processSlice(line, 0, line.length, lineStart);
        }
        lineStart += lineBytes + 1;
        lineChunks.length = 0;
        lineBytes = 0;
      }
      segmentStart = newline + 1;
    }
    if (segmentStart < count) {
      const segment = chunk.subarray(segmentStart);
      lineChunks.push(Buffer.from(segment));
      lineBytes += segment.length;
    }
    offset += count;
  }
  if (lineBytes > 0) {
    const line = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
    processSlice(line, 0, line.length, lineStart);
  }
  return finalizeHistoryMetadata(records, Buffer.concat(tailChunks, tailBytesLength), validOrdinal, physicalOrdinalBase);
}

async function scanHistoryMetadataAsync(file: FileHandle, fileSize: number, tailStart: number, counter?: AsyncReadCounter): Promise<TailHistoryMetadata> {
  const buffer = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
  const lineChunks: Buffer[] = [];
  let lineBytes = 0;
  let lineStart = 0;
  let validOrdinal = 0;
  let physicalOrdinalBase: number | undefined;
  const records: TailMetadataEntry[] = [];
  const tailChunks: Buffer[] = [];
  let tailBytesLength = 0;
  const processSlice = (bytes: Buffer, sliceStart: number, sliceEnd: number, start: number): void => {
    const record = scanMetadataBuffer(bytes, sliceStart, sliceEnd);
    if (!record) return;
    if (physicalOrdinalBase === undefined && start >= tailStart) physicalOrdinalBase = Math.max(0, validOrdinal - 1);
    records.push(record);
    validOrdinal += 1;
  };
  let offset = 0;
  while (offset < fileSize) {
    const { bytesRead: count } = await file.read(buffer, 0, Math.min(buffer.length, fileSize - offset), offset);
    if (!count) throw new Error("Session file truncated while scanning metadata");
    if (counter) counter.bytes += count;
    const chunk = buffer.subarray(0, count);
    const overlapStart = Math.max(tailStart, offset);
    if (overlapStart < offset + count) {
      const addition = chunk.subarray(overlapStart - offset);
      tailChunks.push(Buffer.from(addition));
      tailBytesLength += addition.length;
    }
    let segmentStart = 0;
    for (let newline = chunk.indexOf(0x0a, segmentStart); newline >= 0; newline = chunk.indexOf(0x0a, segmentStart)) {
      if (lineChunks.length === 0) {
        if (newline > segmentStart) processSlice(chunk, segmentStart, newline, lineStart);
        lineStart += newline - segmentStart + 1;
      } else {
        if (newline > segmentStart) {
          lineChunks.push(Buffer.from(chunk.subarray(segmentStart, newline)));
          lineBytes += newline - segmentStart;
        }
        if (lineBytes > 0) {
          const line = Buffer.concat(lineChunks, lineBytes);
          processSlice(line, 0, line.length, lineStart);
        }
        lineStart += lineBytes + 1;
        lineChunks.length = 0;
        lineBytes = 0;
      }
      segmentStart = newline + 1;
    }
    if (segmentStart < count) {
      const segment = chunk.subarray(segmentStart);
      lineChunks.push(Buffer.from(segment));
      lineBytes += segment.length;
    }
    offset += count;
  }
  if (lineBytes > 0) {
    const line = lineChunks.length === 1 ? lineChunks[0] : Buffer.concat(lineChunks, lineBytes);
    processSlice(line, 0, line.length, lineStart);
  }
  return finalizeHistoryMetadata(records, Buffer.concat(tailChunks, tailBytesLength), validOrdinal, physicalOrdinalBase);
}

function parsePreviousEntry(fd: number, start: number): string | null {
  if (start <= 0) return null;
  const previousStart = findPreviousLineStart(fd, start - 1, TAIL_MAX_LINE_BYTES);
  if (previousStart === undefined || previousStart >= start) return null;
  const bytes = readExact(fd, start - previousStart, previousStart);
  const text = bytes.toString("utf8");
  const line = text.split("\n").filter(Boolean).at(-1);
  const entry = line ? parseLine(line) : null;
  return entry?.id && (entry as { type: string }).type !== "session" ? entry.id : null;
}

async function parsePreviousEntryAsync(file: FileHandle, start: number, counter?: AsyncReadCounter): Promise<string | null> {
  if (start <= 0) return null;
  const previousStart = await findPreviousLineStartAsync(file, start - 1, TAIL_MAX_LINE_BYTES, counter);
  if (previousStart === undefined || previousStart >= start) return null;
  const bytes = await readExactAsync(file, start - previousStart, previousStart, counter);
  const text = bytes.toString("utf8");
  const line = text.split("\n").filter(Boolean).at(-1);
  const entry = line ? parseLine(line) : null;
  return entry?.id && (entry as { type: string }).type !== "session" ? entry.id : null;
}

function readTailOnce(path: string, includeHistoryMetadata = false): SessionTailRead {
  const fd = openSync(path, "r");
  try {
    const before = fstatSync(fd);
    const header = readHeader(fd, before.size);
    if (!header) throw new Error("Invalid session header");

    const requestedStart = Math.max(0, before.size - TAIL_TARGET_BYTES);
    let start = requestedStart;
    let startsAtBoundary = start === 0;
    if (start > 0) {
      const previousByte = readExact(fd, 1, start - 1)[0];
      startsAtBoundary = previousByte === 0x0a;
      if (!startsAtBoundary) {
        const expanded = findPreviousLineStart(fd, start, TAIL_MAX_LINE_BYTES);
        if (expanded !== undefined) {
          start = expanded;
          startsAtBoundary = true;
        }
      }
    }
    if (before.size - start > TAIL_MAX_READ_BYTES) {
      // A single giant row is still bounded. Drop its incomplete prefix and
      // let the normal content endpoint recover it when it is addressed.
      start = Math.max(0, before.size - TAIL_MAX_READ_BYTES);
      startsAtBoundary = start === 0 || readExact(fd, 1, start - 1)[0] === 0x0a;
    }

    const metadata = includeHistoryMetadata ? scanHistoryMetadata(fd, before.size, start) : null;
    const bytes = metadata?.tailBytes ?? readExact(fd, before.size - start, start);
    const physicalOrdinalBase = metadata?.physicalOrdinalBase ?? 0;
    const hash = createHash("sha256").update(bytes).digest("hex");
    const parsed = parseRows(bytes, startsAtBoundary);
    const entries = parsed.entries.filter((entry) => (entry as { type: string }).type !== "session");
    const after = fstatSync(fd);
    const named = statSync(path);
    if (!sameFileVersion(before, after) || !sameFileVersion(before, named)) throw new Error("Session file changed while reading tail");

    // Keep the hash in the object identity without exposing it in the public
    // response. It makes the cache entry structurally distinct when a caller
    // inspects it while preserving the existing immutable read contract.
    void hash;
    return {
      path: resolve(path),
      fileMtimeMs: before.mtimeMs,
      fileCtimeMs: before.ctimeMs,
      fileSize: before.size,
      fileDev: before.dev,
      fileIno: before.ino,
      header,
      entries,
      coversEntireFile: start === 0,
      beforeEntryId: startsAtBoundary && start > 0 ? parsePreviousEntry(fd, start) : null,
      rawLeafId: entries.at(-1)?.id ?? null,
      effectiveLeafId: metadata?.effectiveLeafId ?? entries.at(-1)?.id ?? null,
      historyMetadata: metadata !== null,
      physicalOrdinalBase,
      firstUserEntryId: metadata?.firstUserEntryId ?? null,
      firstUserEntryKnown: metadata !== null,
      nodeCount: metadata?.nodeCount ?? entries.filter((entry) => entry.type === "message" && entry.message.role === "user").length,
      totalMessages: metadata?.totalMessages ?? entries.length,
      displayInputs: metadata?.displayInputs ?? new Map(),
      clientMessageIds: metadata?.clientMessageIds ?? new Map(),
      readBytes: bytes.byteLength + HEADER_MAX_BYTES,


      parsedRows: parsed.parsedRows,
    };
  } finally {
    closeSync(fd);
  }
}

class SessionTailChanged extends Error {}

async function readTailOnceAsync(path: string, includeHistoryMetadata: boolean): Promise<SessionTailRead> {
  const file = await openAsync(path, "r");
  try {
    const counter: AsyncReadCounter = { bytes: 0 };
    const before = await file.stat();
    const header = await readHeaderAsync(file, before.size, counter);
    if (!header) throw new Error("Invalid session header");

    const requestedStart = Math.max(0, before.size - TAIL_TARGET_BYTES);
    let start = requestedStart;
    let startsAtBoundary = start === 0;
    if (start > 0) {
      const previousByte = await readExactAsync(file, 1, start - 1, counter);
      startsAtBoundary = previousByte[0] === 0x0a;
      if (!startsAtBoundary) {
        const expanded = await findPreviousLineStartAsync(file, start, TAIL_MAX_LINE_BYTES, counter);
        if (expanded !== undefined) {
          start = expanded;
          startsAtBoundary = true;
        }
      }
    }
    if (before.size - start > TAIL_MAX_READ_BYTES) {
      start = Math.max(0, before.size - TAIL_MAX_READ_BYTES);
      startsAtBoundary = start === 0 || (await readExactAsync(file, 1, start - 1, counter))[0] === 0x0a;
    }

    const metadata = includeHistoryMetadata && header.version === 3
      ? await scanHistoryMetadataAsync(file, before.size, start, counter) : undefined;
    const bytes = metadata?.tailBytes ?? await readExactAsync(file, before.size - start, start, counter);
    const parsed = parseRows(bytes, startsAtBoundary);
    const entries = parsed.entries.filter((entry) => (entry as { type: string }).type !== "session");
    const beforeEntryId = startsAtBoundary && start > 0 ? await parsePreviousEntryAsync(file, start, counter) : null;
    const after = await file.stat();
    const named = await statAsync(path);
    if (!sameFileVersion(before, after) || !sameFileVersion(before, named)) throw new SessionTailChanged("Session file changed while reading tail");
    return {
      path: resolve(path),
      fileMtimeMs: before.mtimeMs,
      fileCtimeMs: before.ctimeMs,
      fileSize: before.size,
      fileDev: before.dev,
      fileIno: before.ino,
      header,
      entries,
      coversEntireFile: start === 0,
      beforeEntryId,
      rawLeafId: entries.at(-1)?.id ?? null,
      effectiveLeafId: metadata?.effectiveLeafId ?? entries.at(-1)?.id ?? null,
      historyMetadata: metadata !== undefined,
      physicalOrdinalBase: metadata?.physicalOrdinalBase ?? 0,
      firstUserEntryId: metadata?.firstUserEntryId ?? null,
      firstUserEntryKnown: metadata !== undefined,
      nodeCount: metadata?.nodeCount ?? entries.filter(entry => entry.type === "message" && entry.message.role === "user").length,
      totalMessages: metadata?.totalMessages ?? entries.filter(entry => entry.type === "message").length,
      displayInputs: metadata?.displayInputs ?? new Map(),
      clientMessageIds: metadata?.clientMessageIds ?? new Map(),
      readBytes: counter.bytes,
      parsedRows: parsed.parsedRows,
    };
  } finally {
    await file.close();
  }
}

/** Read and cache a bounded tail. History metadata is an explicit slower path. */
export function getSessionTailRead(filePath: string, options: { historyMetadata?: boolean; cacheOversized?: boolean } = {}): SessionTailRead {
  const path = resolve(filePath);
  const needHistoryMetadata = options.historyMetadata === true;
  const cacheOversized = options.cacheOversized !== false;
  pruneExpiredSessionTailReadCache();
  const map = tailCache();
  const now = Date.now();
  const cached = map.get(path);
  if (cached && cached.expiresAt > now) {
    let current: Stats;
    try { current = statSync(path); } catch { map.delete(path); scheduleTailExpiry(); throw new Error("Session file not found"); }
    if (cached.value.fileSize === current.size
      && cached.value.fileMtimeMs === current.mtimeMs
      && cached.value.fileCtimeMs === current.ctimeMs
      && cached.value.fileDev === current.dev
      && cached.value.fileIno === current.ino
      && (!needHistoryMetadata || cached.value.historyMetadata)) {
      cached.expiresAt = now + TAIL_SESSION_CACHE_TTL_MS;
      cached.lastUsedAt = now;
      scheduleTailExpiry();
      return cached.value;
    }
    map.delete(path);
    scheduleTailExpiry();
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const value = readTailOnce(path, needHistoryMetadata);
      if (cacheOversized || value.fileSize <= TAIL_CACHE_MAX_NORMAL_FILE_BYTES) {
        cacheTailRead(path, value);
      }
      return value;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export function getSessionHistoryTailRead(filePath: string): Promise<SessionTailRead> {
  return getSessionTailReadAsync(filePath, true);
}

/** The cheap probe shares the validated cache but never scans history before the tail. */
export async function getSessionTailReadAsync(filePath: string, historyMetadata = false): Promise<SessionTailRead> {
  const path = resolve(filePath);
  pruneExpiredSessionTailReadCache();
  const map = tailCache();
  const now = Date.now();
  const cached = map.get(path);
  if (cached && cached.expiresAt > now && (!historyMetadata || cached.value.historyMetadata)) {
    let current: Stats;
    try { current = await statAsync(path); } catch { map.delete(path); scheduleTailExpiry(); throw new Error("Session file not found"); }
    if (sameFileVersion({
      size: cached.value.fileSize, mtimeMs: cached.value.fileMtimeMs, ctimeMs: cached.value.fileCtimeMs,
      dev: cached.value.fileDev, ino: cached.value.fileIno,
    } as Stats, current)) {
      cached.expiresAt = now + TAIL_SESSION_CACHE_TTL_MS;
      cached.lastUsedAt = now;
      scheduleTailExpiry();
      return cached.value;
    }
    map.delete(path);
    scheduleTailExpiry();
  }
  globalThis.__piSessionTailHistoryInFlight ??= new Map();
  const key = JSON.stringify([path, historyMetadata]);
  const pending = globalThis.__piSessionTailHistoryInFlight.get(key);
  if (pending) return pending;
  const promise = (async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        const value = await readTailOnceAsync(path, historyMetadata);
        if (historyMetadata || value.fileSize <= TAIL_CACHE_MAX_NORMAL_FILE_BYTES) cacheTailRead(path, value);
        return value;
      } catch (error) {
        // Retake a proven-invalid history snapshot, not an unreadable one.
        if (!historyMetadata || !(error instanceof SessionTailChanged) || attempt === 3) throw error;
      }
    }
  })().finally(() => globalThis.__piSessionTailHistoryInFlight?.delete(key));
  globalThis.__piSessionTailHistoryInFlight.set(key, promise);
  return promise;
}

export function invalidateSessionTailReadCache(filePath?: string): void {
  const map = globalThis.__piSessionTailCache;
  if (!map) return;
  if (filePath === undefined) map.clear();
  else map.delete(resolve(filePath));
  scheduleTailExpiry();
}

export function pruneExpiredSessionTailReadCache(now = Date.now()): number {
  const map = globalThis.__piSessionTailCache;
  if (!map) {
    scheduleTailExpiry();
    return 0;
  }
  let removed = 0;
  for (const [key, entry] of map) {
    if (entry.expiresAt <= now) {
      map.delete(key);
      removed += 1;
    }
  }
  scheduleTailExpiry();
  return removed;
}

export function readSessionTailEntries(filePath: string): SessionEntry[] {
  return getSessionTailRead(filePath, { cacheOversized: false }).entries.slice();
}
