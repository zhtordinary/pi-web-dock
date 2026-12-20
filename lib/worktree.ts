import { execFile } from "child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "fs";
import { stat as statAsync } from "fs/promises";
import path, { basename, dirname, join, resolve } from "path";
import { promisify } from "util";
import { samePath, toNativePath } from "./paths";
import { isPathWithinRoots } from "./path-security";
import { getGitRemoteUrls } from "./git-changes";
import { projectGitEnvironment } from "./git-environment.ts";
import { selectGitHubRepository } from "./git-github";
import {
  attachDirtySummaryProjection,
  computeWorktreeGraphFromDag,
  type CommitMetaEntry,
  type RawWorktreeRecord,
  type WorktreeDirtySummary,
  type WorktreeGraph,
  type WorktreeInspection,
  type WorktreeInspectionCommitMode,
  WORKTREE_INSPECTION_COMMIT_PAGE_SIZE,
} from "./worktree-graph-types";

const execFileAsync = promisify(execFile);

// ============================================================================
// Project resolution: cwd → { projectRoot, branch }
//
// A worktree's `git rev-parse --git-common-dir` points at the *main* repo's
// .git directory, so its parent is the project root shared by all worktrees.
// Non-git directories resolve to themselves. Results are cached on globalThis
// (hot-reload safe) with a short TTL; add/remove worktree invalidates eagerly.
// ============================================================================

export interface ProjectInfo {
  projectRoot: string;
  /** True when cwd resolves inside a Git repository, including detached HEAD. */
  isGit: boolean;
  /** Current branch of the cwd, null for non-git dirs or detached HEAD */
  branch: string | null;
  /** True when cwd is a linked worktree (not the main checkout) */
  isWorktree: boolean;
  /** True when cwd is the top-level directory of a checkout (main or linked).
   *  False for repo subdirectories and non-git dirs — the worktree switcher
   *  is only meaningful at the top level. */
  isTopLevel: boolean;
  /** Canonical Git-reported checkout path when cwd is a checkout top level. */
  worktreePath?: string;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  isMain: boolean;
}

declare global {
  var __piProjectCache: Map<string, { info: ProjectInfo; expiresAt: number }> | undefined;
  var __piProjectRefresh: Map<string, Promise<ProjectInfo>> | undefined;
  var __piProjectRetryAt: Map<string, number> | undefined;
  var __piProjectCacheGeneration: number | undefined;
  var __piWorktreeGraphCache: Map<string, { graph: WorktreeGraph; expiresAt: number }> | undefined;
}

const PROJECT_CACHE_TTL_MS = 60_000;
const PROJECT_RETRY_MS = 1_000;
const PROJECT_CACHE_MAX_ENTRIES = 256;
const WORKTREE_GRAPH_CACHE_TTL_MS = 60_000;
const WORKTREE_INSPECTION_COMMIT_MAX_LIMIT = 50;

interface WorktreeInspectionOptions {
  commitLimit?: number;
  commitSkip?: number;
}

function normalizeInspectionCommitLimit(value: number | undefined): number {
  return Math.max(1, Math.min(WORKTREE_INSPECTION_COMMIT_MAX_LIMIT, Math.floor(value ?? WORKTREE_INSPECTION_COMMIT_PAGE_SIZE) || WORKTREE_INSPECTION_COMMIT_PAGE_SIZE));
}

function normalizeInspectionCommitSkip(value: number | undefined): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value ?? 0)) : 0;
}

function cacheProject(cache: Map<string, { info: ProjectInfo; expiresAt: number }>, cwd: string, info: ProjectInfo): void {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  cache.delete(cwd);
  cache.set(cwd, { info, expiresAt: now + PROJECT_CACHE_TTL_MS });
  while (cache.size > PROJECT_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function getProjectCache(): Map<string, { info: ProjectInfo; expiresAt: number }> {
  if (!globalThis.__piProjectCache) globalThis.__piProjectCache = new Map();
  return globalThis.__piProjectCache;
}

function getGraphCache(): Map<string, { graph: WorktreeGraph; expiresAt: number }> {
  if (!globalThis.__piWorktreeGraphCache) globalThis.__piWorktreeGraphCache = new Map();
  return globalThis.__piWorktreeGraphCache;
}

export function invalidateProjectCache(): void {
  globalThis.__piProjectCache?.clear();
  globalThis.__piProjectCacheGeneration = (globalThis.__piProjectCacheGeneration ?? 0) + 1;
  globalThis.__piProjectRefresh?.clear();
  globalThis.__piProjectRetryAt?.clear();
  globalThis.__piWorktreeGraphCache?.clear();
}

async function git(cwd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    // Pin the message locale so error-text matching (e.g. the dirty-worktree
    // detection in the DELETE route) works regardless of system language.
    env: projectGitEnvironment(),
  });
  return stdout.trim();
}

/** Run Git without trimming stdout. Porcelain status uses leading spaces. */
async function gitRaw(cwd: string, args: string[], timeoutMs = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: projectGitEnvironment(),
  });
  return stdout;
}

export interface PorcelainStatusEntry {
  status: string;
  paths: string[];
}

/** Parse porcelain v1 -z records without losing leading status columns. */
export function parsePorcelainStatusZ(output: string): PorcelainStatusEntry[] {
  const tokens = output.split("\0");
  const entries: PorcelainStatusEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token || token.length < 2) continue;
    const status = token.slice(0, 2);
    // A status record has a space separator at offset 2. Keep the path
    // opaque; it is only used by the inspect endpoint after redaction.
    const path = token.length > 3 ? token.slice(3) : "";
    const paths = path ? [path] : [];
    // In -z mode rename/copy records carry the old path in the following NUL
    // record. Count and redact the whole entry as one status row.
    if ((status[0] === "R" || status[0] === "C") && index + 1 < tokens.length) {
      const previousPath = tokens[index + 1];
      if (previousPath) paths.push(previousPath);
      index += 1;
    }
    entries.push({ status, paths });
  }
  return entries;
}

function unavailableDirtySummary(): WorktreeDirtySummary {
  return {
    state: "unavailable",
    hasUncommitted: false,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    ignoredCount: 0,
    latestUncommittedMtimeMs: null,
  };
}

/** Summarize status columns only; never return file names from this projector. */
export function summarizePorcelainStatus(output: string): WorktreeDirtySummary {
  const entries = parsePorcelainStatusZ(output);
  let dirtyCount = 0;
  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  let ignoredCount = 0;
  for (const entry of entries) {
    if (entry.status === "!!") {
      ignoredCount += 1;
      continue;
    }
    dirtyCount += 1;
    if (entry.status === "??") {
      untrackedCount += 1;
      continue;
    }
    if (entry.status[0] !== " " && entry.status[0] !== "!") stagedCount += 1;
    if (entry.status[1] !== " " && entry.status[1] !== "!") unstagedCount += 1;
  }
  return {
    state: dirtyCount > 0 ? "dirty" : "clean",
    hasUncommitted: dirtyCount > 0,
    dirtyCount,
    stagedCount,
    unstagedCount,
    untrackedCount,
    ignoredCount,
    latestUncommittedMtimeMs: null,
  };
}

async function latestUncommittedMtimeMs(
  worktreePath: string,
  entries: readonly PorcelainStatusEntry[],
): Promise<number | null> {
  const mtimes = await Promise.all(entries
    .filter((entry) => entry.status !== "!!")
    .map(async (entry) => {
      const targetRelPath = entry.paths[0];
      if (!targetRelPath) return undefined;
      try {
        const stat = await statAsync(join(worktreePath, targetRelPath));
        return Number.isFinite(stat.mtimeMs) ? Math.round(stat.mtimeMs) : undefined;
      } catch {
        // Deleted, renamed-away, or inaccessible files have no current mtime.
        return undefined;
      }
    }));
  return mtimes.reduce<number | null>(
    (current, mtime) => mtime === undefined ? current : Math.max(current ?? 0, mtime),
    null,
  );
}

/** Collect status summaries for all registered worktrees in one graph request. */
export async function collectWorktreeDirtySummaries(
  worktrees: readonly Pick<WorktreeInfo, "path">[],
): Promise<Map<string, WorktreeDirtySummary>> {
  const rows: Array<readonly [string, WorktreeDirtySummary]> = new Array(worktrees.length);
  let nextIndex = 0;
  const workerCount = Math.min(8, worktrees.length);
  const workers = Array.from({ length: workerCount }, () => (async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= worktrees.length) return;
      const path = worktrees[index]!.path;
      try {
        const output = await gitRaw(
          path,
          ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"],
          8_000,
        );
        const entries = parsePorcelainStatusZ(output);
        const summary = summarizePorcelainStatus(output);
        rows[index] = [path, {
          ...summary,
          latestUncommittedMtimeMs: await latestUncommittedMtimeMs(path, entries),
        }];
      } catch {
        rows[index] = [path, unavailableDirtySummary()];
      }
    }
  })());
  await Promise.all(workers);
  return new Map(rows);
}

export function canonicalizeCaseOnlyPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!filePath || (platform !== "win32" && platform !== "darwin") || platform !== process.platform) {
    return filePath;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const resolved = pathApi.resolve(filePath);
  const parsedRoot = pathApi.parse(resolved).root;
  const segments = resolved.slice(parsedRoot.length).split(pathApi.sep).filter(Boolean);
  let current = parsedRoot;
  for (let index = 0; index < segments.length; index++) {
    const next = pathApi.join(current, segments[index]!);
    try {
      if (lstatSync(next).isSymbolicLink()) {
        current = next;
        continue;
      }
      const canonicalLeaf = pathApi.basename(realpathSync.native(next));
      current = canonicalLeaf ? pathApi.join(current, canonicalLeaf) : next;
    } catch {
      return pathApi.join(current, ...segments.slice(index));
    }
  }
  return current;
}

function realPathOrSelf(filePath: string): string {
  try {
    return process.platform === "win32" || process.platform === "darwin"
      ? realpathSync.native(filePath)
      : realpathSync(filePath);
  } catch {
    return canonicalizeCaseOnlyPath(filePath);
  }
}

/**
 * Group removed project-local worktrees back under their repository.
 * Historical sibling worktree paths remain readable for existing sessions;
 * inference never relocates their execution cwd.
 */
function inferRemovedWorktree(cwd: string): ProjectInfo | null {
  const parent = dirname(cwd);
  const grandparent = dirname(parent);
  const repoRoot = basename(parent) === ".worktrees"
    ? grandparent
    : parent.endsWith("-worktrees")
      ? parent.slice(0, -"-worktrees".length)
      : basename(grandparent) === "worktrees" && basename(cwd).startsWith("pi-worktree-")
        ? join(dirname(grandparent), basename(parent))
        : null;
  if (!repoRoot || !existsSync(join(repoRoot, ".git"))) return null;
  return { projectRoot: realPathOrSelf(repoRoot), isGit: true, branch: basename(cwd), isWorktree: true, isTopLevel: true };
}

/**
 * Resolve a cwd's project identity with stale-while-revalidate caching.
 *
 * Within PROJECT_CACHE_TTL_MS the cached value is returned directly. After
 * that the stale value is still returned immediately while a background
 * refresh re-runs git; callers (chiefly the session list, which fans out over
 * every project cwd) therefore never wait on git subprocesses once a cwd has
 * been resolved once. Concurrent lookups for the same cwd share one promise.
 * add/removeWorktree invalidate eagerly via invalidateProjectCache().
 */
export async function resolveProject(cwd: string): Promise<ProjectInfo> {
  const cache = getProjectCache();
  const cached = cache.get(cwd);
  const now = Date.now();
  if (cached && cached.expiresAt > now) return cached.info;

  // Serve the stale entry now; refresh out of band.
  if (cached) {
    void refreshProjectInBackground(cwd).catch(() => {});
    return cached.info;
  }

  const generation = globalThis.__piProjectCacheGeneration ?? 0;
  const info = await refreshProjectInBackground(cwd);
  return (globalThis.__piProjectCacheGeneration ?? 0) === generation ? info : resolveProject(cwd);
}

/**
 * The cached project identity without waiting on git, for display-only callers.
 * A cwd not resolved yet in this process reads as unknown while a background
 * probe fills the cache: git in some folders (iCloud Drive) blocks ~10 s and
 * must not stall a whole response after every restart.
 */
export function peekProject(cwd: string): ProjectInfo | undefined {
  const cached = getProjectCache().get(cwd);
  if (!cached || cached.expiresAt <= Date.now()) void refreshProjectInBackground(cwd).catch(() => {});
  return cached?.info;
}

function isTransientGitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
  return failure.killed === true || typeof failure.signal === "string"
    || ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"].includes(failure.code ?? "");
}

function refreshProjectInBackground(cwd: string): Promise<ProjectInfo> {
  const inflight = (globalThis.__piProjectRefresh ??= new Map<string, Promise<ProjectInfo>>());
  const pending = inflight.get(cwd);
  if (pending) return pending;
  const retryAt = (globalThis.__piProjectRetryAt ??= new Map<string, number>());
  const fallback = () => getProjectCache().get(cwd)?.info
    ?? { projectRoot: cwd, isGit: false, branch: null, isWorktree: false, isTopLevel: false };
  if ((retryAt.get(cwd) ?? 0) > Date.now()) return Promise.resolve(fallback());
  const generation = globalThis.__piProjectCacheGeneration ?? 0;
  const task = resolveProjectUncached(cwd)
    .then((info) => {
      if ((globalThis.__piProjectCacheGeneration ?? 0) === generation) {
        retryAt.delete(cwd);
        cacheProject(getProjectCache(), cwd, info);
      }
      return info;
    })
    .catch((error: unknown) => {
      if (!isTransientGitError(error)) throw error;
      if ((globalThis.__piProjectCacheGeneration ?? 0) === generation) {
        retryAt.delete(cwd);
        retryAt.set(cwd, Date.now() + PROJECT_RETRY_MS);
        if (retryAt.size > PROJECT_CACHE_MAX_ENTRIES) retryAt.delete(retryAt.keys().next().value!);
      }
      return fallback();
    })
    .finally(() => {
      if (inflight.get(cwd) === task) inflight.delete(cwd);
    });
  inflight.set(cwd, task);
  return task;
}

/** Only skip Git when repository discovery is certainly impossible. */
function hasGitAncestor(cwd: string): boolean {
  if (process.env.GIT_DIR !== undefined || process.env.GIT_WORK_TREE !== undefined
      || process.env.GIT_COMMON_DIR !== undefined || cwd.split(/[\\/]+/).includes("..")) return true;
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    try {
      if (lstatSync(dir).isSymbolicLink()) return true;
    } catch {
      return true;
    }
    for (const marker of [".git", "HEAD"]) {
      try {
        lstatSync(join(dir, marker));
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") return true;
      }
    }
    if (dirname(dir) === dir) return false;
  }
}

/** Resolve a shared Git directory to its verified checkout, or keep a bare repository itself. */
async function repoRootFromCommonDir(commonDir: string): Promise<string> {
  const parent = dirname(commonDir);
  if (basename(commonDir) === ".git") return parent;
  const candidates = [parent];
  try {
    const configured = await git(commonDir, ["config", "--file", join(commonDir, "config"), "--get", "core.worktree"]);
    if (configured) candidates.unshift(resolve(commonDir, configured));
  } catch {
    // A bare repository may have no checkout configured.
  }
  for (const candidate of candidates) {
    try {
      const marker = join(candidate, ".git");
      const stat = lstatSync(marker);
      if (!stat.isFile() || stat.size > 8192) continue;
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(marker, "utf8"));
      if (match && samePath(realPathOrSelf(resolve(candidate, match[1])), realPathOrSelf(commonDir))) return candidate;
    } catch {
      // Only a checkout whose .git file points back can claim this directory.
    }
  }
  return commonDir;
}

async function inferRemovedWorktreeAsync(cwd: string): Promise<ProjectInfo | null> {
  // The synchronous inference is based only on the task-owned worktree layout
  // and repository markers, so it is safe to use after Git rejects a stale cwd.
  return inferRemovedWorktree(cwd);
}

async function resolveProjectUncached(cwd: string): Promise<ProjectInfo> {
  let info: ProjectInfo;
  try {
    if (!existsSync(cwd)) {
      return inferRemovedWorktree(cwd)
        ?? { projectRoot: canonicalizeCaseOnlyPath(cwd), isGit: false, branch: null, isWorktree: false, isTopLevel: false };
    }
    if (!hasGitAncestor(cwd)) {
      return { projectRoot: canonicalizeCaseOnlyPath(cwd), isGit: false, branch: null, isWorktree: false, isTopLevel: false };
    }
    const out = await gitRaw(cwd, [
      "rev-parse", "--path-format=absolute",
      "--git-common-dir", "--git-dir", "--show-toplevel",
      "--abbrev-ref", "HEAD", "--show-prefix", "--is-inside-work-tree",
    ]);
    const lines = out.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const [commonDirRaw, gitDirRaw, toplevelRaw, ref, cwdPrefix = "", insideWorkTree = "false"] = lines.map((l, index) => index === 3 ? l : l.trim());
    // Git's --show-prefix is empty at a checkout top level. It avoids
    // comparing a user-entered path spelling with Git's canonical spelling.
    // --is-inside-work-tree rejects an explicit GIT_DIR/GIT_WORK_TREE that
    // points at another checkout while cwd is outside that work tree.
    // Only the first three lines are paths — `ref` is a branch name and must
    // keep its forward slashes (`feature/foo`).
    const [commonDir, gitDir, toplevel] = [commonDirRaw, gitDirRaw, toplevelRaw].map(toNativePath);
    // For a linked worktree, --git-dir differs from --git-common-dir.
    // Only collapse *worktree toplevels* into the main repo. A session whose
    // cwd is a subdirectory of a repo keeps its own project identity —
    // grouping subdirs under the repo root would change where new sessions
    // are created for existing users.
    const isTopLevel = insideWorkTree === "true" && cwdPrefix === "";
    const isWorktreeTopLevel = !samePath(gitDir, commonDir) && isTopLevel;
    const topLevelProjectRoot = isWorktreeTopLevel ? await repoRootFromCommonDir(commonDir) : toplevel;
    info = {
      projectRoot: isTopLevel ? realPathOrSelf(topLevelProjectRoot) : canonicalizeCaseOnlyPath(cwd),
      isGit: true,
      branch: ref && ref !== "HEAD" ? ref : null,
      isWorktree: isWorktreeTopLevel,
      isTopLevel,
      ...(isTopLevel ? { worktreePath: realPathOrSelf(toplevel) } : {}),
    };
  } catch (error) {
    if (isTransientGitError(error)) throw error;
    // A linked checkout whose `.git` pointer was removed is still grouped with
    // its repository. A real `.git` directory is an independent repository and
    // must remain a fallback even when Git refuses it.
    const ownRepository = (() => {
      try { return lstatSync(join(cwd, ".git")).isDirectory(); } catch { return false; }
    })();
    info = (ownRepository ? null : await inferRemovedWorktreeAsync(cwd))
      ?? { projectRoot: canonicalizeCaseOnlyPath(cwd), isGit: false, branch: null, isWorktree: false, isTopLevel: false };
  }

  return info;
}

// ============================================================================
// Worktree operations
//
// These take any directory inside the repo (a worktree, the main checkout, or
// a subdirectory) and resolve the main repo root themselves via the git
// common dir, so callers can pass session cwds directly.
// ============================================================================

/** Main checkout or bare repository, or throws for non-git dirs. */
async function getRepoRoot(cwd: string): Promise<string> {
  const commonDir = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return realPathOrSelf(await repoRootFromCommonDir(toNativePath(commonDir)));
}

export async function listRawWorktrees(cwd: string): Promise<RawWorktreeRecord[]> {
  const out = await git(cwd, ["worktree", "list", "--porcelain"]);
  const worktrees: RawWorktreeRecord[] = [];
  let current: { path?: string; branch?: string | null; head?: string; prunable?: boolean } | null = null;
  let mainIsBare = false;

  const flush = () => {
    if (current?.path) {
      if (!current.prunable && existsSync(current.path)) {
        worktrees.push({
          path: current.path,
          branch: current.branch ?? null,
          head: current.head ?? "",
          isMain: worktrees.length === 0,
        });
      }
    }
    current = null;
  };

  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: toNativePath(line.slice("worktree ".length).trim()) };
    } else if (line.trim() === "bare" && current && worktrees.length === 0) {
      mainIsBare = true;
    } else if (line.startsWith("HEAD ") && current) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line.startsWith("prunable") && current) {
      current.prunable = true;
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  const main = worktrees[0];
  if (main && !mainIsBare && !existsSync(join(main.path, ".git"))) {
    const commonDir = toNativePath(await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    if (samePath(main.path, commonDir)) {
      const checkout = await repoRootFromCommonDir(commonDir);
      if (!samePath(checkout, commonDir)) main.path = checkout;
    }
  }
  return worktrees;
}

export async function listWorktrees(cwd: string): Promise<WorktreeInfo[]> {
  const raw = await listRawWorktrees(cwd);
  return raw.map(({ path, branch, isMain }) => ({ path, branch, isMain }));
}

export async function buildWorktreeGraph(
  cwd: string,
  options?: { forceRefresh?: boolean; worktrees?: readonly RawWorktreeRecord[] },
): Promise<WorktreeGraph> {
  const effectiveCwd = existsSync(cwd) ? cwd : (await resolveProject(cwd)).projectRoot;
  const commonDirRaw = await git(effectiveCwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const commonDir = toNativePath(commonDirRaw);
  const projectRoot = realPathOrSelf(await repoRootFromCommonDir(commonDir));

  const cache = getGraphCache();
  const cached = cache.get(projectRoot);
  const cachedWorktrees = new Map(cached?.graph.worktrees.map((worktree) => [worktree.path, worktree]));
  const sameInventory = !options?.worktrees || (cachedWorktrees.size === options.worktrees.length
    && options.worktrees.every((worktree) => {
      const cachedWorktree = cachedWorktrees.get(worktree.path);
      return cachedWorktree?.head === worktree.head && cachedWorktree.branch === worktree.branch && cachedWorktree.isMain === worktree.isMain;
    }));
  if (!options?.forceRefresh && cached && cached.expiresAt > Date.now() && sameInventory) {
    return cached.graph;
  }

  const rawWorktrees = options?.worktrees ?? await listRawWorktrees(projectRoot);
  const mainHead = rawWorktrees.find((w) => w.isMain)?.head ?? rawWorktrees[0]?.head ?? "";

  const headSet = new Set<string>();
  if (mainHead) headSet.add(mainHead);
  for (const w of rawWorktrees) {
    if (w.head) headSet.add(w.head);
  }

  let dagLines: string[] = [];
  if (headSet.size > 0) {
    try {
      const dagOut = await git(
        projectRoot,
        ["rev-list", "--parents", "--topo-order", "--max-count=5000", ...headSet],
        15_000,
      );
      dagLines = dagOut.split("\n");
    } catch {
      dagLines = [];
    }
  }

  // Collect main spine commits (up to 300) + all worktree heads/bases for commit metadata lookup
  const parentFirst = new Map<string, string>();
  for (const line of dagLines) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] && parts[1]) parentFirst.set(parts[0], parts[1]);
  }
  const lookupShas = new Set<string>(headSet);
  let cur = mainHead;
  let steps = 0;
  while (cur && steps < 400) {
    lookupShas.add(cur);
    const next = parentFirst.get(cur);
    if (!next || lookupShas.size > 1000) break;
    cur = next;
    steps += 1;
  }

  const commitMeta = new Map<string, CommitMetaEntry>();
  const shaList = [...lookupShas].filter(Boolean);
  const CHUNK_SIZE = 200;
  for (let i = 0; i < shaList.length; i += CHUNK_SIZE) {
    const chunk = shaList.slice(i, i + CHUNK_SIZE);
    try {
      const logOut = await git(
        projectRoot,
        ["log", "--no-walk", "--format=%H%x09%ct%x09%cI%x09%an%x09%s", ...chunk],
        10_000,
      );
      for (const row of logOut.split("\n")) {
        if (!row.trim()) continue;
        const [sha, ctStr, isoDate, author, ...subjectParts] = row.split("\t");
        if (!sha) continue;
        commitMeta.set(sha, {
          timestamp: Number.parseInt(ctStr ?? "0", 10) || 0,
          isoDate: isoDate ?? "",
          author: author ?? "",
          subject: subjectParts.join("\t"),
        });
      }
    } catch {
      // Best-effort metadata lookup
    }
  }

  const spineSet = new Set<string>();
  let spineCursor = mainHead;
  while (spineCursor && !spineSet.has(spineCursor)) {
    spineSet.add(spineCursor);
    const next = parentFirst.get(spineCursor);
    if (!next) break;
    spineCursor = next;
  }

  const reflogTargets = rawWorktrees.filter((w) => !w.isMain && w.head && spineSet.has(w.head));
  const reflogByPath = new Map<string, string[]>();
  if (reflogTargets.length > 0) {
    await Promise.all(reflogTargets.map(async (w) => {
      try {
        const refArg = w.branch ? `refs/heads/${w.branch}` : "HEAD";
        const refCwd = w.branch ? projectRoot : w.path;
        const out = await git(refCwd, ["reflog", "show", "-n", "200", "--format=%H%x09%gs", refArg], 5_000);
        if (out) reflogByPath.set(w.path, out.split("\n"));
      } catch {
        // Missing or expired reflog falls back to pure DAG classification.
      }
    }));
  }

  const graph = computeWorktreeGraphFromDag(
    projectRoot,
    rawWorktrees.map((w) => {
      const reflog = reflogByPath.get(w.path);
      return reflog ? { ...w, reflog } : w;
    }),
    dagLines,
    commitMeta,
  );
  // Status is a separate, read-only projection. Collect it for every
  // registered checkout while building the graph so the list can render WIP
  // counts without issuing one inspect request per row.
  const dirtySummaries = await collectWorktreeDirtySummaries(rawWorktrees);
  const projectedGraph = attachDirtySummaryProjection(graph, dirtySummaries);
  // Resolve GitHub repository when remote exists
  let githubRepository: { owner: string; repo: string } | null = null;
  let githubUrl: string | null = null;
  try {
    const remotes = await getGitRemoteUrls(projectRoot);
    if (remotes && remotes.length > 0) {
      const parsed = selectGitHubRepository(remotes);
      if (parsed) {
        githubRepository = { owner: parsed.owner, repo: parsed.repo };
        githubUrl = `https://github.com/${parsed.owner}/${parsed.repo}`;
      }
    }
  } catch {
    // Best-effort remote lookup
  }
  projectedGraph.githubRepository = githubRepository;
  projectedGraph.githubUrl = githubUrl;

  cache.set(projectRoot, { graph: projectedGraph, expiresAt: Date.now() + WORKTREE_GRAPH_CACHE_TTL_MS });
  return projectedGraph;
}

const SENSITIVE_STATUS_PATH_RE = /(?:^|[\\/])(?:(?:\.env|[^\\/]+\.env)(?:[.][^\\/]*)?|credentials?(?:[-_.][^\\/]*)?|secrets?(?:[-_.][^\\/]*)?|\.npmrc|\.netrc|\.docker(?:config(?:json)?)?|authorized_keys|known_hosts|id_(?:rsa|dsa|ecdsa|ed25519)(?:[.][^\\/]*)?|[^\\/]+\.(?:pem|key|p12|pfx|crt|cer|der|jks|keystore))(?:[\\/]|$)|(?:^|[\\/])[^\\/]*(?:token|secret|password|private[-_]?key|access[-_]?key|api[-_]?key)[^\\/]*$/i;

function redactStatusPath(path: string): string {
  const candidates = path.split(/\s+->\s+/);
  return candidates.some((candidate) => SENSITIVE_STATUS_PATH_RE.test(candidate.replace(/^['"]|['"]$/g, "")))
    ? "[sensitive path omitted]"
    : path;
}

export async function inspectWorktreeNode(
  cwd: string,
  targetWorktreePath: string,
  options: WorktreeInspectionOptions = {},
): Promise<WorktreeInspection> {
  const effectiveCwd = existsSync(cwd) ? cwd : (await resolveProject(cwd)).projectRoot;
  const worktrees = await listRawWorktrees(effectiveCwd);
  const target = findWorktreeByPath(worktrees, realPathOrSelf(targetWorktreePath));
  if (!target) {
    throw new Error(`Not a worktree of this repository: ${targetWorktreePath}`);
  }

  const graph = await buildWorktreeGraph(effectiveCwd, { worktrees });
  const graphItem = graph.worktrees.find((worktree) => samePath(worktree.path, target.path));
  const commitMode: WorktreeInspectionCommitMode = graphItem?.isMain ? "head-history" : "since-base";
  const commitLimit = normalizeInspectionCommitLimit(options.commitLimit);
  const commitSkip = normalizeInspectionCommitSkip(options.commitSkip);
  const logArgs = graphItem?.isMain
    ? ["log", `--max-count=${commitLimit + 1}`, `--skip=${commitSkip}`, "--format=%H%x09%cI%x09%an%x09%s"]
    : graphItem && graphItem.baseCommit !== graphItem.head
      ? ["log", `--max-count=${commitLimit + 1}`, `--skip=${commitSkip}`, "--format=%H%x09%cI%x09%an%x09%s", `${graphItem.baseCommit}..HEAD`]
      : null;
  const [statusOut, logOut] = await Promise.all([
    gitRaw(target.path, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignored=matching"], 8_000),
    logArgs ? git(target.path, logArgs, 8_000) : Promise.resolve(""),
  ]);

  const dirtyEntries = parsePorcelainStatusZ(statusOut).filter((entry) => entry.status !== "!!");
  const dirtyFiles = (await Promise.all(
    dirtyEntries.map(async (entry) => {
      let mtimeMs: number | undefined;
      const targetRelPath = entry.paths[0];
      if (targetRelPath) {
        try {
          const st = await statAsync(join(target.path, targetRelPath));
          mtimeMs = Math.round(st.mtimeMs);
        } catch {
          // File may be deleted, renamed away, or inaccessible
        }
      }
      return {
        status: entry.status.trim() || "M",
        path: redactStatusPath(entry.paths.join(" -> ")),
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      };
    }),
  ))
    .sort((left, right) => {
      const leftMtime = left.mtimeMs ?? Number.NEGATIVE_INFINITY;
      const rightMtime = right.mtimeMs ?? Number.NEGATIVE_INFINITY;
      return rightMtime - leftMtime || left.path.localeCompare(right.path);
    })
    .slice(0, 40);

  const parsedCommits = logOut
    ? logOut
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((row) => {
          const [sha, isoDate, author, ...subjectParts] = row.split("\t");
          return {
            sha: sha ?? "",
            shortSha: (sha ?? "").slice(0, 8),
            isoDate: isoDate ?? "",
            author: author ?? "",
            subject: subjectParts.join("\t"),
          };
        })
    : [];
  const commits = parsedCommits.slice(0, commitLimit);

  return {
    path: target.path,
    dirtyCount: dirtyEntries.length,
    dirtyFiles,
    commitMode,
    hasMoreCommits: parsedCommits.length > commitLimit,
    commits,
  };
}

function findWorktreeByPath(worktrees: readonly WorktreeInfo[], candidate: string): WorktreeInfo | undefined {
  return worktrees.find((worktree) => samePath(worktree.path, candidate));
}

/** Include prunable registrations when proving a failed creation left no checkout. */
export async function isWorktreeRegistered(cwd: string, path: string): Promise<boolean> {
  const output = await gitRaw(cwd, ["worktree", "list", "--porcelain", "-z"]);
  return output.split("\0").some((field) => field.startsWith("worktree ") && samePath(toNativePath(field.slice(9)), path));
}

export function findCurrentWorktreePath(worktrees: readonly WorktreeInfo[], cwd: string): string | null {
  if (!cwd || !existsSync(cwd)) return null;
  const actualCwd = realPathOrSelf(cwd);
  return [...worktrees]
    .sort((a, b) => b.path.length - a.path.length)
    .find((worktree) => isPathWithinRoots(actualCwd, new Set([realPathOrSelf(worktree.path)])))?.path ?? null;
}

function sanitizeBranchForDir(branch: string): string {
  return branch.replace(/[\/\\:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
}

export async function addWorktree(
  cwd: string,
  branch: string,
  beforeCreate?: (projectRoot: string, worktreePath: string) => void,
  baseRef?: string,
): Promise<{ path: string; branch: string }> {
  const trimmed = branch.trim();
  if (!trimmed) throw new Error("Branch name is required");

  const dirName = sanitizeBranchForDir(trimmed);
  if (!dirName || dirName === "." || dirName === "..") throw new Error(`Invalid branch name: ${branch}`);
  if (baseRef !== undefined && (!baseRef.trim() || baseRef.length > 512 || /^-/.test(baseRef) || /[\x00-\x1f\x7f]/.test(baseRef))) {
    throw new Error("Invalid base reference");
  }

  const repoRoot = await getRepoRoot(cwd);
  const baseDir = join(repoRoot, ".worktrees");
  if (lstatSync(baseDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(".worktrees must be a physical directory, not a symbolic link");
  }
  // The project owns its ignore policy; creating a checkout never edits it.
  try {
    await git(repoRoot, ["check-ignore", "--quiet", "--", ".worktrees/"]);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
    throw new Error("Add /.worktrees/ to the project root .gitignore before creating a worktree");
  }
  const worktreePath = join(baseDir, dirName);
  if (existsSync(worktreePath)) {
    throw new Error(`Directory already exists: ${worktreePath}`);
  }
  mkdirSync(baseDir, { recursive: true });

  // Reuse the branch if it already exists, otherwise create it (from the
  // already-fetched remote tip when available, else local HEAD). We do not
  // fetch here: worktree creation must stay a local, offline-safe operation.
  let branchExists = false;
  try {
    await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/heads/${trimmed}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists && baseRef !== undefined) throw new Error("A base reference cannot be used with an existing branch");
  const explicitBase = baseRef === undefined ? undefined : await git(repoRoot, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]);
  beforeCreate?.(repoRoot, worktreePath);
  try {
    // Large repos (30k+ files) can take minutes to checkout.
    const WORKTREE_TIMEOUT = 5 * 60_000;
    if (branchExists) {
      await git(repoRoot, ["worktree", "add", "--", worktreePath, trimmed], WORKTREE_TIMEOUT);
    } else {
      // New branch: prefer the remote-tracking tip (refs/remotes/origin/<branch>)
      // over local HEAD when the user already fetched it; fall back to HEAD.
      let startFrom = explicitBase;
      if (!startFrom) {
        try {
          await git(repoRoot, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${trimmed}`]);
          startFrom = `refs/remotes/origin/${trimmed}`;
        } catch {
          startFrom = undefined;
        }
      }
      const addArgs = ["worktree", "add", "-b", trimmed, "--", worktreePath];
      if (startFrom) addArgs.push(startFrom);
      await git(repoRoot, addArgs, WORKTREE_TIMEOUT);
    }
  } catch (error) {
    throw new Error(extractGitError(error));
  }

  invalidateProjectCache();
  return { path: worktreePath, branch: trimmed };
}

/** Capture a linked worktree's owning checkout before its directory is moved. */
export async function linkedWorktreeForTrash(path: string): Promise<{ cwd: string; path: string } | null> {
  const project = await resolveProject(path);
  if (!project.isWorktree || !project.isTopLevel) return null;
  const worktrees = await listWorktrees(path);
  const target = findWorktreeByPath(worktrees, realPathOrSelf(path));
  const main = worktrees.find((item) => item.isMain);
  return target && !target.isMain && main ? { cwd: main.path, path: target.path } : null;
}

/** Remove only the captured Git registration after its directory reached the trash. */
export async function unregisterTrashedWorktree(target: { cwd: string; path: string }): Promise<void> {
  if (lstatSync(target.path, { throwIfNoEntry: false })) throw new Error("Worktree path was recreated; Git registration was kept");
  await git(target.cwd, ["worktree", "remove", "--", target.path]);
  invalidateProjectCache();
}

export interface WorktreeDirectoryIdentity {
  path: string;
  dev: number;
  ino: number;
}

export function assertWorktreeDirectoryIdentity(path: string, expected: WorktreeDirectoryIdentity): void {
  try {
    const stat = lstatSync(path);
    if (Number.isSafeInteger(expected.dev) && Number.isSafeInteger(expected.ino) && expected.ino > 0
      && stat.isDirectory() && !stat.isSymbolicLink() && stat.dev === expected.dev && stat.ino === expected.ino
      && samePath(realpathSync(path), expected.path)) return;
  } catch { /* The captured directory is no longer accessible. */ }
  throw new Error("Worktree safety unknown: directory identity changed");
}

export async function removeWorktree(
  cwd: string,
  worktreePath: string,
  force = false,
  expected?: WorktreeDirectoryIdentity,
  options?: { allowIgnored?: boolean },
): Promise<void> {
  const worktrees = await listWorktrees(cwd);
  // Git reports worktrees by their real path; the caller's may run through a link
  // (macOS's /var and /tmp are links to /private/...).
  const target = findWorktreeByPath(worktrees, realPathOrSelf(worktreePath));
  if (!target) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
  if (target.isMain) throw new Error("Cannot remove the main worktree");
  if (expected) assertWorktreeDirectoryIdentity(target.path, expected);
  if (!force) {
    const summary = (await collectWorktreeDirtySummaries([target])).get(target.path);
    if (!summary || summary.state === "unavailable") throw new Error("Worktree safety unknown: working tree status is unavailable");
    if (summary.ignoredCount && !options?.allowIgnored) throw new Error("Worktree removal refused: ignored files are present");
  }
  if (expected) assertWorktreeDirectoryIdentity(target.path, expected);

  try {
    await git(cwd, ["worktree", "remove", ...(force ? ["--force"] : []), target.path]);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  invalidateProjectCache();
}

/** Rename the branch checked out in a linked worktree; its directory and sessions stay where they are. */
export async function renameWorktreeBranch(cwd: string, worktreePath: string, newBranch: string): Promise<{ path: string; branch: string }> {
  const trimmed = newBranch.trim();
  if (!trimmed) throw new Error("Branch name is required");
  const worktrees = await listWorktrees(cwd);
  const target = findWorktreeByPath(worktrees, realPathOrSelf(worktreePath));
  if (!target) throw new Error(`Not a worktree of this repository: ${worktreePath}`);
  if (target.isMain) throw new Error("Cannot rename the main worktree's branch");
  if (!target.branch) throw new Error("The worktree has a detached HEAD; there is no branch to rename");
  if (target.branch === trimmed) return { path: target.path, branch: trimmed };
  try {
    await git(target.path, ["branch", "-m", "--", target.branch, trimmed]);
  } catch (error) {
    throw new Error(extractGitError(error));
  }
  invalidateProjectCache();
  return { path: target.path, branch: trimmed };
}

/**
 * Git refuses to remove a dirty worktree, or one containing initialized
 * submodules, without --force. A locked worktree needs a double force and is
 * deliberately not matched: offering a single force there would just fail.
 */
export function worktreeRemovalRequiresForce(message: string): boolean {
  return worktreeHasUncommittedFiles(message) || /containing submodules/i.test(message);
}

/** The refusal is about modified or untracked files, not initialized submodules. */
export function worktreeHasUncommittedFiles(message: string): boolean {
  return /contains modified or untracked files|is dirty/i.test(message);
}

function extractGitError(error: unknown): string {
  const stderr = (error as { stderr?: string }).stderr;
  if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
  return error instanceof Error ? error.message : String(error);
}
