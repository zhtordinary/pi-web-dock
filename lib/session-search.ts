import type { AssistantMessage, SessionInfo } from "./types";
import { splitFinalAssistantBlocks } from "./message-display";
import { MAX_SEARCHABLE_MARKDOWN_CHARS, parseSessionSearchTerms, visibleMarkdownText } from "./session-search-text";
export { parseSessionSearchTerms };
import { skillExpansionToCommand } from "./slash-display";
import { readSessionRecap } from "./session-recap";

export interface SessionSearchResult {
  session: SessionInfo;
  entryId?: string;
  blockIndex: number;
  before: string;
  match: string;
  after: string;
}

export interface SessionSearchResponse {
  results: SessionSearchResult[];
  truncated: boolean;
}

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createInterface } from "node:readline";

/**
 * Session-content search uses the same visible-text boundary as the find bar:
 * user text and final assistant answer text only. Tool/process details,
 * question-analysis records, metadata and oversized collapsed payloads are not
 * searchable because the opened transcript cannot locate them.
 */

const SNIPPET_RADIUS = 90;

/** Clip `t` around the first occurrence of `q`, returning a readable excerpt. */
function clipText(t: string, q: string, radius: number, prefix = ""): string {
  const ti = t.toLowerCase().indexOf(q);
  if (ti === -1) return "";
  const start = Math.max(0, ti - radius);
  const end = Math.min(t.length, ti + q.length + radius);
  return (
    prefix +
    (start > 0 ? "…" : "") +
    t.slice(start, end) +
    (end < t.length ? "…" : "")
  );
}

/** Extract raw searchable message blocks before Markdown/skill normalization. */
export interface RawSearchSegment {
  role: "user" | "assistant";
  raw: string;
  collapseSkill: boolean;
  rawLower?: string;
  visible?: string;
  lower?: string;
}

const INLINE_MARKDOWN_SPLITTER_RE = /[*_`~<\[\]\\&$!\r]| {2,}\n/;

function hasMissingChar(haystackLower: string, needleLower: string): boolean {
  for (let i = 0; i < needleLower.length; i += 1) {
    if (!haystackLower.includes(needleLower[i])) return true;
  }
  return false;
}

export function getRawSessionMessageSegments(message: { role?: string; content?: unknown } | undefined): RawSearchSegment[] {
  if (!message || (message.role !== "user" && message.role !== "assistant")) return [];
  let content = message.content;
  if (message.role === "assistant" && Array.isArray(content)) {
    content = splitFinalAssistantBlocks({ ...message, content } as AssistantMessage).answerBlocks;
  }
  const rawTexts: string[] = [];
  if (Array.isArray(content)) {
    for (const c of content) {
      if (!c || typeof c !== "object") continue;
      const part = c as { type?: string; text?: unknown };
      if (part.type === "text" && typeof part.text === "string") rawTexts.push(part.text);
    }
  } else if (typeof content === "string") {
    rawTexts.push(content);
  }
  if (message.role === "user") {
    const joined = rawTexts.join("\n");
    return joined ? [{ role: "user", raw: joined, collapseSkill: true }] : [];
  }
  return rawTexts.filter(Boolean).map((raw) => ({ role: "assistant" as const, raw, collapseSkill: false }));
}

/** Resolve and memoize a segment's visible text only when a term can possibly match it. */
export function resolveSearchSegmentForTerm(segment: RawSearchSegment, termLower: string): { visible: string; lower: string } | null {
  if (segment.visible !== undefined && segment.lower !== undefined) {
    return { visible: segment.visible, lower: segment.lower };
  }
  if (segment.collapseSkill) {
    const compactSkill = skillExpansionToCommand(segment.raw);
    if (compactSkill) {
      segment.visible = compactSkill;
      segment.lower = compactSkill.toLowerCase();
      return { visible: segment.visible, lower: segment.lower };
    }
  }
  if (segment.raw.length > MAX_SEARCHABLE_MARKDOWN_CHARS) {
    segment.visible = "";
    segment.lower = "";
    return { visible: "", lower: "" };
  }
  const rawLower = (segment.rawLower ??= segment.raw.toLowerCase());
  if (!rawLower.includes(termLower)) {
    if (!INLINE_MARKDOWN_SPLITTER_RE.test(segment.raw)) return null;
    if (!segment.raw.includes("&") && hasMissingChar(rawLower, termLower)) return null;
  }
  segment.visible = visibleMarkdownText(segment.raw, { collapseSkill: segment.collapseSkill });
  segment.lower = segment.visible.toLowerCase();
  return { visible: segment.visible, lower: segment.lower };
}

/** Extract visible transcript segments with the same block boundaries as MessageView. */
export function getSessionMessageTextSegments(message: { role?: string; content?: unknown } | undefined): string[] {
  if (!message) return [];
  let content = message.content;
  if (message.role === "assistant" && Array.isArray(content)) {
    content = splitFinalAssistantBlocks({ ...message, content } as AssistantMessage).answerBlocks;
  }
  const rawTexts: string[] = [];
  if (Array.isArray(content)) {
    for (const c of content) {
      if (!c || typeof c !== "object") continue;
      const part = c as { type?: string; text?: unknown };
      if (part.type === "text" && typeof part.text === "string") rawTexts.push(part.text);
    }
  } else if (typeof content === "string") {
    rawTexts.push(content);
  }
  if (message.role === "user") {
    const visible = visibleMarkdownText(rawTexts.join("\n"), { collapseSkill: true });
    return visible ? [visible] : [];
  }
  return rawTexts.map((text) => visibleMarkdownText(text)).filter(Boolean);
}

export interface SessionSearchCount {
  /** The file exceeded the bounded scan budget; matches are partial. */
  incomplete?: boolean;
  /** Total occurrences across visible message text and session titles. */
  matchCount: number;
  /** Occurrences inside user/assistant text; title matches are excluded. */
  contentMatchCount: number;
  /** Occurrences inside session names and persisted recap titles. */
  titleMatchCount: number;
  snippets: string[];
}

/** Match a session ID case-insensitively, including partial IDs. */
export function sessionIdMatchesQuery(sessionId: string, q: string): boolean {
  const query = q.trim().toLowerCase();
  return query.length >= 2 && sessionId.trim().toLowerCase().includes(query);
}

interface SearchAccumulator {
  snippets: string[];
  seen: Set<string>;
  matchCount: number;
  contentMatchCount: number;
  titleMatchCount: number;
}

const SEARCHABLE_MESSAGE_ROLE_RE = /"message"\s*:\s*\{\s*"role"\s*:\s*"(user|assistant)"/;
const MAX_NON_SEARCHABLE_LINE_PARSE_CHARS = 64 * 1024;
const SEARCH_CACHE_MAX_ENTRIES = 512;
const SEARCH_CACHE_MAX_CHARS = 32 * 1024 * 1024;
const SEARCH_SCAN_MAX_CHARS = 32 * 1024 * 1024;
const SEARCH_SCAN_MAX_LINE_CHARS = 4 * 1024 * 1024;

interface SearchableTitle {
  text: string;
  lower: string;
}

interface SessionSearchSurface {
  content: RawSearchSegment[];
  titles: SearchableTitle[];
  chars: number;
  incomplete: boolean;
}

type SearchCacheEntry = { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; surface: SessionSearchSurface };
const searchCache = new Map<string, SearchCacheEntry>();
let searchCacheChars = 0;

function emptySearchCount(): SessionSearchCount {
  return { matchCount: 0, contentMatchCount: 0, titleMatchCount: 0, snippets: [] };
}

function mergeTermCounts(states: SearchAccumulator[], incomplete = false): SessionSearchCount {
  if (states.length === 0) return incomplete ? { ...emptySearchCount(), incomplete: true } : emptySearchCount();
  const contentComplete = states.every((state) => state.contentMatchCount > 0);
  const titleComplete = states.every((state) => state.titleMatchCount > 0);
  if (!contentComplete && !titleComplete) return incomplete ? { ...emptySearchCount(), incomplete: true } : emptySearchCount();
  const useContent = contentComplete;
  const counts = states.map((state) => useContent ? state.contentMatchCount : state.titleMatchCount);
  const matchCount = Math.min(...counts);
  const contentMatchCount = useContent ? matchCount : 0;
  const titleMatchCount = useContent ? 0 : matchCount;
  const snippets: string[] = [];
  const seen = new Set<string>();
  for (const state of states) {
    for (const snippet of state.snippets) {
      if (snippets.length >= 3 || seen.has(snippet)) continue;
      seen.add(snippet);
      snippets.push(snippet);
    }
  }
  return { ...(incomplete ? { incomplete: true } : {}), matchCount, contentMatchCount, titleMatchCount, snippets };
}

function recordMatches(text: string, lower: string, q: string, prefix: string, state: SearchAccumulator, source: "content" | "title"): void {
  if (!q) return;
  let idx = lower.indexOf(q);
  while (idx !== -1) {
    state.matchCount += 1;
    if (source === "content") state.contentMatchCount += 1;
    else state.titleMatchCount += 1;
    if (state.snippets.length < 3) {
      const snip = clipText(text, q, SNIPPET_RADIUS, prefix);
      if (snip && !state.seen.has(snip)) {
        state.seen.add(snip);
        state.snippets.push(snip);
      }
    }
    idx = lower.indexOf(q, idx + q.length);
  }
}

function extractLineSurface(line: string, surface: SessionSearchSurface): void {
  if (line.length > SEARCH_SCAN_MAX_LINE_CHARS) {
    if (SEARCHABLE_MESSAGE_ROLE_RE.test(line)) surface.incomplete = true;
    return;
  }
  // Tool-result and metadata lines can contain megabytes of output. Skip
  // lines that cannot be user/assistant messages or session/recap titles
  // before parsing JSON.
  const searchableMessageLine = SEARCHABLE_MESSAGE_ROLE_RE.test(line);
  if (!searchableMessageLine) {
    if (line.length > MAX_NON_SEARCHABLE_LINE_PARSE_CHARS) return;
    const maybeMessage = line.includes('"message"') && (line.includes('"user"') || line.includes('"assistant"'));
    const maybeTitle = line.includes('"session_info"') || line.includes('"session-recap-title:result"');
    if (!maybeMessage && !maybeTitle) return;
  }

  let obj: unknown = null;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (!obj || typeof obj !== "object") return;
  const record = obj as {
    type?: unknown;
    name?: unknown;
    message?: { role?: string; content?: unknown };
  };
  const message = record.message;
  if (message?.role === "user" || message?.role === "assistant") {
    for (const segment of getRawSessionMessageSegments(message)) {
      surface.content.push(segment);
      surface.chars += segment.raw.length;
    }
    return;
  }

  if (record.type === "session_info" && typeof record.name === "string" && record.name) {
    surface.titles.push({ text: record.name, lower: record.name.toLowerCase() });
    surface.chars += record.name.length;
    return;
  }
  const recapTitle = readSessionRecap(record)?.title;
  if (recapTitle) {
    surface.titles.push({ text: recapTitle, lower: recapTitle.toLowerCase() });
    surface.chars += recapTitle.length;
  }
}

function countQueryInSurface(surface: SessionSearchSurface, q: string): SessionSearchCount {
  const query = q.trim();
  if (!query) return emptySearchCount();
  const terms = parseSessionSearchTerms(query);
  // `""` is intentionally a literal query, matching the upstream search contract.
  const effectiveTerms = (terms.length > 0 ? terms : [query]).map((term) => term.toLowerCase());
  const states = effectiveTerms.map((): SearchAccumulator => ({
    snippets: [], seen: new Set(), matchCount: 0, contentMatchCount: 0, titleMatchCount: 0,
  }));

  for (const segment of surface.content) {
    for (let index = 0; index < effectiveTerms.length; index += 1) {
      const term = effectiveTerms[index];
      const resolved = resolveSearchSegmentForTerm(segment, term);
      if (resolved && resolved.lower) {
        recordMatches(resolved.visible, resolved.lower, term, `${segment.role}: `, states[index], "content");
      }
    }
  }
  for (const title of surface.titles) {
    for (let index = 0; index < effectiveTerms.length; index += 1) {
      recordMatches(title.text, title.lower, effectiveTerms[index], "title: ", states[index], "title");
    }
  }
  return effectiveTerms.length === 1 ? finishSearch(states[0], surface.incomplete) : mergeTermCounts(states, surface.incomplete);
}

function finishSearch(state: SearchAccumulator, incomplete = false): SessionSearchCount {
  return {
    ...(incomplete ? { incomplete: true } : {}),
    matchCount: state.matchCount,
    contentMatchCount: state.contentMatchCount,
    titleMatchCount: state.titleMatchCount,
    snippets: state.snippets,
  };
}

/** Count query occurrences within visible message and session-title text. */
export function countQueryInSession(text: string, q: string): SessionSearchCount {
  const query = q.trim();
  if (!query) return emptySearchCount();
  const surface: SessionSearchSurface = { content: [], titles: [], chars: 0, incomplete: false };
  for (const line of text.split("\n")) {
    if (surface.chars >= SEARCH_SCAN_MAX_CHARS) {
      surface.incomplete = true;
      break;
    }
    extractLineSurface(line, surface);
    if (surface.incomplete) break;
  }
  return countQueryInSurface(surface, query);
}

async function readSearchSurface(filePath: string, signal?: AbortSignal): Promise<SessionSearchSurface> {
  let stamp;
  try {
    const current = await stat(filePath);
    stamp = { dev: current.dev, ino: current.ino, size: current.size, mtimeMs: current.mtimeMs, ctimeMs: current.ctimeMs };
  } catch {
    throw new Error("Session file is unavailable");
  }
  const cached = searchCache.get(filePath);
  if (cached && Object.entries(stamp).every(([key, value]) => cached[key as keyof typeof stamp] === value)) {
    searchCache.delete(filePath);
    searchCache.set(filePath, cached);
    return cached.surface;
  }
  if (cached) {
    searchCache.delete(filePath);
    searchCacheChars -= cached.surface.chars;
  }

  if (signal?.aborted) throw new Error("Search aborted");
  const surface: SessionSearchSurface = { content: [], titles: [], chars: 0, incomplete: false };
  const input = createReadStream(filePath, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const abort = () => input.destroy(new Error("Search aborted"));
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for await (const line of lines) {
      if (signal?.aborted) throw new Error("Search aborted");
      if (surface.chars >= SEARCH_SCAN_MAX_CHARS) {
        surface.incomplete = true;
        break;
      }
      extractLineSurface(line, surface);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    lines.close();
    input.destroy();
  }
  // Re-stat after reading: an append or atomic replacement during the scan is
  // not stored under the earlier stamp and will be read fresh next time.
  let after;
  try {
    const current = await stat(filePath);
    after = { dev: current.dev, ino: current.ino, size: current.size, mtimeMs: current.mtimeMs, ctimeMs: current.ctimeMs };
  } catch {
    return surface;
  }
  if (!surface.incomplete && surface.chars <= SEARCH_CACHE_MAX_CHARS && Object.entries(stamp).every(([key, value]) => after[key as keyof typeof stamp] === value)) {
    while (searchCache.size >= SEARCH_CACHE_MAX_ENTRIES || searchCacheChars + surface.chars > SEARCH_CACHE_MAX_CHARS) {
      const oldest = searchCache.entries().next().value as [string, SearchCacheEntry] | undefined;
      if (!oldest) break;
      searchCache.delete(oldest[0]);
      searchCacheChars -= oldest[1].surface.chars;
    }
    if (searchCache.size < SEARCH_CACHE_MAX_ENTRIES && searchCacheChars + surface.chars <= SEARCH_CACHE_MAX_CHARS) {
      searchCache.set(filePath, { ...stamp, surface });
      searchCacheChars += surface.chars;
    }
  }
  return surface;
}

/** Stream a session file, reusing a bounded stamp-keyed extracted search surface. */
export async function countQueryInSessionFile(filePath: string, q: string, signal?: AbortSignal): Promise<SessionSearchCount> {
  if (!q.trim()) return emptySearchCount();
  return countQueryInSurface(await readSearchSurface(filePath, signal), q);
}
