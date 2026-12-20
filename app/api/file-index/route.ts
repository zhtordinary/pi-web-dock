import { NextRequest, NextResponse } from "next/server";
import { execFile } from "child_process";
import { promisify } from "util";
import { homedir } from "os";
import fs from "fs";
import path from "path";
import { isWindowsAbsolutePath } from "@/lib/paths";
import { hasParentDirectorySegment, hasWindowsStreamSegment } from "@/lib/path-security";
import { buildEntriesFromFiles, filterFileEntries, isExplicitPathLikeQuery, parseExplicitPathQuery, type ExplicitPathQuery, type FileIndexEntry } from "@/lib/file-fuzzy";
import { isAlwaysHiddenPath, isHiddenOutsideGit } from "@/lib/file-tree-visibility";
import { readOnlyGitEnvironment } from "@/lib/git-environment";

const execFileAsync = promisify(execFile);

/** Cap on the plain (no-query) response used as the client-side index */
const MAX_FILES = 5000;
/** Hard caps on the full in-memory listing that ?q= searches against */
const GIT_HARD_CAP = 200_000;
const WALK_HARD_CAP = 50_000;
const MAX_WALK_DIRECTORIES = 2_000;
const MAX_WALK_MS = 1_500;
const MAX_WALK_DEPTH = 8;
const MAX_QUERY_LENGTH = 500;
const MAX_EXPLICIT_PATH_LENGTH = 4096;
const MAX_DIRECT_MATCHES = 200;
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;

interface FileListing {
  /** Full listing up to the hard cap (not the client cap) */
  files: string[];
  /** True when even the hard cap was exceeded */
  hardTruncated: boolean;
}

interface CacheEntry {
  listing: FileListing;
  /** Derived lazily on the first ?q= search against this listing */
  entries?: FileIndexEntry[];
  expiresAt: number;
}

// Per-cwd cache on globalThis so it survives Next.js hot-reload; the @ menu
// re-requests on every open and searches on every keystroke, so listings must
// not be recomputed within a short window.
declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

async function listWithGit(cwd: string, hideGitIgnored: boolean): Promise<FileListing | null> {
  try {
    const ignoreArgs = hideGitIgnored ? ["--exclude-standard"] : [];
    const { stdout } = await execFileAsync(
      "git",
      ["-C", cwd, "-c", "core.fsmonitor=false", "ls-files", "--cached", "--others", ...ignoreArgs, "-z"],
      { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: readOnlyGitEnvironment() },
    );
    const all = [...new Set(stdout.split("\0").filter((file) => file && !isAlwaysHiddenPath(file)))];
    if (all.length > GIT_HARD_CAP) {
      return { files: all.slice(0, GIT_HARD_CAP), hardTruncated: true };
    }
    return { files: all, hardTruncated: false };
  } catch {
    // Not a git repo (or git unavailable) — caller falls back to readdir walk.
    return null;
  }
}

async function listWithWalk(cwd: string): Promise<FileListing> {
  const files: string[] = [];
  const started = Date.now();
  let truncated = false;
  // BFS so shallow files win when the cap truncates the listing.
  const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: cwd, rel: "", depth: 0 }];
  for (let index = 0; index < queue.length; index++) {
    if (Date.now() - started > MAX_WALK_MS) return { files, hardTruncated: true };
    if (index > 0 && index % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const { abs, rel, depth } = queue[index];
    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirents) {
      const childRel = rel ? `${rel}/${d.name}` : d.name;
      // The file tree's name list, only for this non-git fallback. Git repos
      // rely on .gitignore instead (matches the TUI's fd behavior).
      if (isHiddenOutsideGit(d.name, childRel)) continue;
      if (d.isDirectory()) {
        if (depth + 1 <= MAX_WALK_DEPTH) {
          if (queue.length >= MAX_WALK_DIRECTORIES) truncated = true;
          else queue.push({ abs: path.join(abs, d.name), rel: childRel, depth: depth + 1 });
        }
      } else if (d.isFile()) {
        if (files.length >= WALK_HARD_CAP) {
          return { files, hardTruncated: true };
        }
        files.push(childRel);
      }
    }
  }
  return { files, hardTruncated: truncated };
}

function explicitPathParent(cwd: string, query: ExplicitPathQuery): string {
  const prefix = query.prefix || ".";
  if (query.kind === "home") {
    if (prefix === "~") return homedir();
    return path.resolve(homedir(), prefix.slice(2).replaceAll("\\", "/"));
  }
  if (query.kind === "windows" || query.kind === "unc") {
    return path.win32.resolve(prefix.replaceAll("/", "\\"));
  }
  return path.resolve(cwd, prefix);
}

function explicitDisplayPath(query: ExplicitPathQuery, name: string): string {
  if (query.prefix === "~") return `~/${name}`;
  if (query.prefix.endsWith("/") || query.prefix.endsWith("\\")) return `${query.prefix}${name}`;
  return `${query.prefix}${query.separator}${name}`;
}

/**
 * List exactly one directory for an explicit path query. This deliberately
 * bypasses the recursive project index; every returned path keeps the user's
 * prefix so the next completion can continue from the same location.
 */
function listExplicitPathMatches(cwd: string, rawQuery: string, limit: number): FileIndexEntry[] {
  if (rawQuery.length > MAX_EXPLICIT_PATH_LENGTH || CONTROL_CHARACTER_RE.test(rawQuery)) return [];
  const parsed = parseExplicitPathQuery(rawQuery);
  if (!parsed || hasWindowsStreamSegment(rawQuery)) return [];
  let parent: string;
  try {
    parent = explicitPathParent(cwd, parsed);
    const parentStat = fs.statSync(parent);
    if (!parentStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const caseInsensitive = parsed.kind === "windows" || parsed.kind === "unc" || process.platform === "win32";
  const wanted = caseInsensitive ? parsed.segment.toLowerCase() : parsed.segment;
  try {
    const entries = fs.readdirSync(parent, { withFileTypes: true });
    const matches: FileIndexEntry[] = [];
    for (const entry of entries) {
      if (isAlwaysHiddenPath(entry.name)) continue;
      const candidate = caseInsensitive ? entry.name.toLowerCase() : entry.name;
      if (!candidate.startsWith(wanted)) continue;
      let isDir = entry.isDirectory();
      if (!isDir && entry.isSymbolicLink()) {
        try { isDir = fs.statSync(path.join(parent, entry.name)).isDirectory(); } catch { /* dangling link */ }
      }
      matches.push({ path: explicitDisplayPath(parsed, entry.name), isDir });
    }
    matches.sort((left, right) => left.path.localeCompare(right.path));
    return matches.slice(0, Math.min(MAX_DIRECT_MATCHES, Math.max(1, limit)));
  } catch {
    return [];
  }
}

// GET /api/file-index?cwd=/abs/path[&q=query][&hideGitIgnored=1]
// Without q: { files: string[] (relative to cwd, capped at MAX_FILES),
// truncated: boolean } — the client-side index for local filtering.
// With q: { matches: { path, isDir }[] } — ranked against the FULL listing so
// repos larger than MAX_FILES still find deep files (cap applied after
// matching, like the TUI passing the query to fd).
export async function GET(req: NextRequest) {
  try {
    const cwd = req.nextUrl.searchParams.get("cwd")?.trim() ?? "";
    if (!cwd || cwd.length > MAX_EXPLICIT_PATH_LENGTH || CONTROL_CHARACTER_RE.test(cwd)
      || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd)) || hasParentDirectorySegment(cwd)) {
      return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
    }
    const rawQuery = req.nextUrl.searchParams.get("q") ?? "";
    const query = rawQuery.slice(0, MAX_QUERY_LENGTH);
    const limitParam = Number.parseInt(req.nextUrl.searchParams.get("limit") ?? "", 10);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : undefined;

    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }
    if (isExplicitPathLikeQuery(rawQuery)) {
      return NextResponse.json({ matches: listExplicitPathMatches(cwd, rawQuery, limit ?? 20) });
    }
    const hideGitIgnored = req.nextUrl.searchParams.get("hideGitIgnored") === "1";
    const cacheKey = `${cwd}\0${hideGitIgnored ? "hide-ignored" : "show-ignored"}`;
    const cache = getIndexCache();
    const now = Date.now();
    let cached = cache.get(cacheKey);
    if (!cached || cached.expiresAt <= now) {
      const listing = (await listWithGit(cwd, hideGitIgnored)) ?? await listWithWalk(cwd);
      for (const [key, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(key);
      }
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
      cached = { listing, expiresAt: now + CACHE_TTL_MS };
      cache.set(cacheKey, cached);
    }

    if (query) {
      cached.entries ??= buildEntriesFromFiles(cached.listing.files);
      const matches = limit === undefined
        ? filterFileEntries(cached.entries, query)
        : filterFileEntries(cached.entries, query, limit);
      return NextResponse.json({ matches });
    }

    const { files, hardTruncated } = cached.listing;
    return NextResponse.json({
      files: files.slice(0, MAX_FILES),
      truncated: hardTruncated || files.length > MAX_FILES,
    });
  } catch {
    return NextResponse.json({ error: "Unable to index files" }, { status: 500 });
  }
}
