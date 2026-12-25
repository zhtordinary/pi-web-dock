// Pure helpers for the chat input's @ file autocomplete. Mirrors the pi TUI's
// behavior: @ triggers at line start or after whitespace, entries are ranked
// with the TUI's scoreEntry ladder, and completions insert a plain path.
// The @ is a menu trigger, not part of the path copied into a model prompt.

export interface AtQueryMatch {
  /** Index of the @ character, or the path token after a directory was picked. */
  start: number;
  /** Text typed after the @ (quotes stripped); may be empty */
  query: string;
  /** True when the token uses the "..." quoted form. */
  quoted: boolean;
  /** The directory/file token inserted by the previous completion. */
  folder?: { before: string; inserted: string };
}

export interface FileIndexEntry {
  /** Path relative to the session cwd, "/"-separated, no trailing slash */
  path: string;
  isDir: boolean;
}

export type ExplicitPathKind = "relative" | "home" | "posix" | "windows" | "unc";

export interface ExplicitPathQuery {
  raw: string;
  /** Prefix retained in each completion value, including its original separators. */
  prefix: string;
  /** Current path segment used for direct-child filtering. */
  segment: string;
  kind: ExplicitPathKind;
  separator: "/" | "\\";
}

const EXPLICIT_PATH_MAX_LENGTH = 4096;
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const UNC_RE = /^[\\/]{2}/;

function pathLikePrefix(query: string): boolean {
  return query === "~"
    || query.startsWith("~/")
    || query.startsWith("~\\")
    || query.startsWith("./")
    || query.startsWith(".\\")
    || query.startsWith("../")
    || query.startsWith("..\\")
    || query.startsWith("/")
    || WINDOWS_DRIVE_RE.test(query)
    || UNC_RE.test(query);
}

/** Whether an @ query is an explicit path completion rather than fuzzy project search. */
export function isExplicitPathQuery(query: string): boolean {
  return parseExplicitPathQuery(query) !== null;
}

/** Whether the query should be sent to the guarded direct-child path endpoint. */
export function isExplicitPathLikeQuery(query: string): boolean {
  return pathLikePrefix(query);
}

/**
 * Parse a path-shaped @ query without touching the filesystem. Invalid or
 * unsafe path forms return null so the API can fail closed instead of falling
 * back to a recursive project search.
 */
export function parseExplicitPathQuery(query: string): ExplicitPathQuery | null {
  if (!pathLikePrefix(query) || !query || query.length > EXPLICIT_PATH_MAX_LENGTH || CONTROL_CHARACTER_RE.test(query)) return null;
  const isWindows = WINDOWS_DRIVE_RE.test(query) || UNC_RE.test(query) || query.startsWith("~\\");
  if (UNC_RE.test(query)) {
    const roots = query.slice(2).split(/[\\/]+/).filter(Boolean);
    if (roots.length < 2) return null;
  }
  const withoutDrive = /^[A-Za-z]:/.test(query) ? query.slice(2) : query;
  if (isWindows && withoutDrive.includes(":")) return null;
  const separatorIndex = Math.max(query.lastIndexOf("/"), query.lastIndexOf("\\"));
  const prefix = separatorIndex >= 0 ? query.slice(0, separatorIndex + 1) : query === "~" ? "~" : "";
  const segment = separatorIndex >= 0 ? query.slice(separatorIndex + 1) : "";
  const kind: ExplicitPathKind = UNC_RE.test(query)
    ? "unc"
      : WINDOWS_DRIVE_RE.test(query)
        ? "windows"
        : query === "~" || query.startsWith("~/") || query.startsWith("~\\")
          ? "home"
        : query.startsWith("/")
          ? "posix"
          : "relative";
  return {
    raw: query,
    prefix,
    segment,
    kind,
    separator: (query.includes("\\") && !query.includes("/") ? "\\" : "/"),
  };
}

/**
 * Detect an @ file token immediately before the cursor. The @ must be at the
 * start of the text or preceded by whitespace (same rule as the TUI), so
 * emails like foo@bar never trigger. Supports the in-progress quoted form
 * @"my dir/fi so drill-down into space-containing paths keeps working.
 */
export function extractAtQuery(textBeforeCursor: string): AtQueryMatch | null {
  const quoted = /(?:^|\s)@"([^"\n]*)$/.exec(textBeforeCursor);
  if (quoted) {
    return {
      start: textBeforeCursor.length - (quoted[1].length + 2),
      query: quoted[1],
      quoted: true,
    };
  }
  const plain = /(?:^|\s)@([^\s"]*)$/.exec(textBeforeCursor);
  if (plain) {
    return {
      start: textBeforeCursor.length - (plain[1].length + 1),
      query: plain[1],
      quoted: false,
    };
  }
  return null;
}

/**
 * Re-derive the active file menu after a completion removed the @ marker.
 * A picked directory keeps the menu open while the user drills into it; a
 * picked file re-opens it when Backspace removes its trailing separator.
 */
export function nextAtQuery(previous: AtQueryMatch | null, text: string, caret: number): AtQueryMatch | null {
  const beforeCaret = text.slice(0, caret);
  const folder = previous?.folder;
  if (folder && beforeCaret.startsWith(folder.before + folder.inserted)) {
    const token = beforeCaret.slice(folder.before.length);
    const quoted = token.startsWith('"');
    if (quoted ? /^"[^"\n]*$/.test(token) : /^[^\s"]*$/.test(token)) {
      return { start: folder.before.length, query: quoted ? token.slice(1) : token, quoted, folder };
    }
  }
  return extractAtQuery(beforeCaret);
}

function pathDepth(p: string): number {
  let depth = 0;
  for (let i = 0; i < p.length; i++) {
    if (p[i] === "/") depth++;
  }
  return depth;
}

/**
 * Build the entry list from the server's flat file list, deriving directory
 * entries from file paths (the index API only returns files). Base order is
 * shallow-first then alphabetical, which is what an empty @ query shows.
 */
export function buildEntriesFromFiles(files: string[]): FileIndexEntry[] {
  const dirs = new Set<string>();
  for (const f of files) {
    let idx = f.indexOf("/");
    while (idx !== -1) {
      dirs.add(f.slice(0, idx));
      idx = f.indexOf("/", idx + 1);
    }
  }
  const entries: FileIndexEntry[] = [];
  for (const d of dirs) entries.push({ path: d, isDir: true });
  for (const f of files) {
    if (!f) continue;
    entries.push({ path: f, isDir: false });
  }
  entries.sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || a.path.localeCompare(b.path));
  return entries;
}

function isSubsequence(needle: string, haystack: string): boolean {
  if (!needle) return true;
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

/**
 * TUI scoreEntry ladder (exact 100 / prefix 80 / substring 50 / path substring
 * 30, directories +10) plus a low-weight subsequence fallback so genuinely
 * fuzzy queries like "chinp" still find components/ChatInput.tsx.
 *
 * Queries containing "/" are ranked against the full relative path instead of
 * the basename — this is what makes drill-down work: after inserting "src/",
 * the query "src/" prefix-matches every entry inside src/ (and excludes the
 * src directory itself, since "src" does not start with "src/").
 */
function scoreEntry(entry: FileIndexEntry, lowerQuery: string): number {
  const lowerPath = entry.path.toLowerCase();
  let score = 0;
  if (lowerQuery.includes("/")) {
    if (lowerPath === lowerQuery) score = 100;
    else if (lowerPath.startsWith(lowerQuery)) score = 80;
    else if (lowerPath.includes(lowerQuery)) score = 50;
    else if (isSubsequence(lowerQuery, lowerPath)) score = 10;
  } else {
    const slash = lowerPath.lastIndexOf("/");
    const lowerName = slash === -1 ? lowerPath : lowerPath.slice(slash + 1);
    if (lowerName === lowerQuery) score = 100;
    else if (lowerName.startsWith(lowerQuery)) score = 80;
    else if (lowerName.includes(lowerQuery)) score = 50;
    else if (lowerPath.includes(lowerQuery)) score = 30;
    else if (isSubsequence(lowerQuery, lowerPath)) score = 10;
  }
  if (entry.isDir && score > 0) score += 10;
  return score;
}

export const AT_RESULT_LIMIT = 20;

export function filterFileEntries(
  entries: FileIndexEntry[],
  query: string,
  limit: number = AT_RESULT_LIMIT,
): FileIndexEntry[] {
  const lowerQuery = query.toLowerCase();
  if (!lowerQuery) return entries.slice(0, limit);

  const scored: Array<{ entry: FileIndexEntry; score: number }> = [];
  for (const entry of entries) {
    const score = scoreEntry(entry, lowerQuery);
    if (score > 0) scored.push({ entry, score });
  }
  scored.sort((a, b) =>
    b.score - a.score
    || pathDepth(a.entry.path) - pathDepth(b.entry.path)
    || a.entry.path.localeCompare(b.entry.path));
  return scored.slice(0, limit).map((s) => s.entry);
}

export interface AtInsertion {
  /** Text that replaces the @token */
  text: string;
  /** Caret position relative to the start of `text` after insertion */
  cursorOffset: number;
}

/**
 * Replacement for the @ token when a suggestion is confirmed. The TUI writes
 * a plain path, quotes whitespace, and protects command-like prefixes.
 */
function pathSeparator(path: string): "/" | "\\" {
  return path.includes("\\") && !path.includes("/") ? "\\" : "/";
}

function pathText(entryPath: string, forceQuotes = false): string {
  const path = entryPath.startsWith("!") ? `./${entryPath}` : entryPath;
  // A root child at the beginning of a prompt would be parsed as a slash
  // command, so quote it just like the Pi TUI.
  const needsQuotes = forceQuotes || /\s/.test(path) || /^\/[^/]+$/.test(path);
  return needsQuotes ? `"${path}"` : path;
}

export function buildAtInsertText(entryPath: string, isDir: boolean, forceQuotes = false): AtInsertion {
  const separator = pathSeparator(entryPath);
  const path = isDir && !entryPath.endsWith("/") && !entryPath.endsWith("\\") ? `${entryPath}${separator}` : entryPath;
  const text = pathText(path, forceQuotes);
  if (isDir) return { text, cursorOffset: text.endsWith('"') ? text.length - 1 : text.length };
  return { text: `${text} `, cursorOffset: text.length + 1 };
}

/**
 * Closed path insert for one-shot inserts (for example, the file explorer's
 * mention button). Directories are closed too, with a trailing slash/space.
 */
export function buildAtMentionText(entryPath: string, isDir: boolean): string {
  const separator = pathSeparator(entryPath);
  const path = isDir && !entryPath.endsWith("/") && !entryPath.endsWith("\\") ? `${entryPath}${separator}` : entryPath;
  return `${pathText(path)} `;
}

/** Closed file @mention scoped to one logical line or an inclusive line range. */
export function buildFileLineMentionText(entryPath: string, startLine: number, endLine: number): string {
  const firstLine = Math.max(1, Math.min(startLine, endLine));
  const lastLine = Math.max(1, Math.max(startLine, endLine));
  const lineSuffix = firstLine === lastLine ? `:${firstLine}` : `:${firstLine}-${lastLine}`;
  return `${pathText(entryPath)}${lineSuffix} `;
}

export function buildFileAtMentionsText(entryPaths: string[]): string {
  return entryPaths.map((entryPath) => buildAtMentionText(entryPath, false)).join("");
}
