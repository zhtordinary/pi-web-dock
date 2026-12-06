import { cpSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from "fs";
import { createHash } from "crypto";
import { spawnSync } from "child_process";
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from "path";
import { homedir } from "os";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { withStateFileTransaction } from "./state-file-transaction";
import { directoryOpenMode, writePrivateFileAtomicSync } from "./atomic-file";
import type { ArchiveIntentManifest } from "./session-archive-intent";

const SESSION_HEADER_MAX_BYTES = 64 * 1024;

function readFirstLine(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(SESSION_HEADER_MAX_BYTES);
    const bytes = readSync(fd, buf, 0, SESSION_HEADER_MAX_BYTES, 0);
    if (bytes === 0) return undefined;
    return buf.toString("utf8", 0, bytes).split("\n", 1)[0];
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** 读 session 首行 header 的 cwd，失败返回空串。 */
export function getPiSessionRoots() {
  const agentDir = getAgentDir();
  return {
    agentDir,
    sessionsDir: join(agentDir, "sessions"),
    archivedSessionsDir: join(agentDir, "archived_sessions"),
    // Token Monitor keeps recoverable deleted Pi sessions here.
    deletedSessionsDir: join(agentDir, "deleted_sessions"),
  };
}

function getRelativePathIfInside(filePath: string, dirPath: string): string | null {
  const rel = relative(dirPath, filePath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel;
}

function isRealDirectory(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function isPathInside(filePath: string, dirPath: string): boolean {
  const rel = relative(dirPath, filePath);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Archived history is readable but cannot own an executing AgentSession. */
export function assertSessionFileExecutable(filePath: string): void {
  if (!filePath) return;
  const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
  const file = resolvePath(filePath);
  const moved = isPathInside(file, sessionsDir) && !existsSync(file)
    && existsSync(join(archivedSessionsDir, relative(sessionsDir, file)));
  if (isPathInside(file, archivedSessionsDir) || moved) {
    throw Object.assign(new Error("Session is archived; restore it before executing"), { code: "session_archived" });
  }
}

function listSessionFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const filePath = join(dir, entry.name);
      if (entry.isDirectory()) visit(filePath);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(filePath);
    }
  };
  visit(root);
  return files;
}

const SIDE_SESSION_META_TYPE = "pi-web:side";
const SIDE_SESSION_HEAD_BYTES = 64 * 1024;

interface SessionParentLinkRewrite {
  sourceParentPath: string;
  targetParentPath: string;
}

interface SideSessionMove {
  sourcePath: string;
  targetPath: string;
}

export function readSideParentSessionId(filePath: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(SIDE_SESSION_HEAD_BYTES);
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    for (const line of buffer.toString("utf8", 0, bytes).split("\n").slice(0, 4)) {
      if (!line.trim()) continue;
      let entry: { type?: unknown; customType?: unknown; data?: unknown };
      try { entry = JSON.parse(line.replace(/\r$/, "")) as typeof entry; } catch { continue; }
      if (entry.type !== "custom" || entry.customType !== SIDE_SESSION_META_TYPE
        || !entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
      const data = entry.data as { version?: unknown; parentSessionId?: unknown };
      if (data.version === 1 && typeof data.parentSessionId === "string" && data.parentSessionId) return data.parentSessionId;
    }
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  return undefined;
}

export function listSideSessionFiles(parentPath: string, parentSessionId = readSessionId(parentPath)): string[] {
  if (!parentSessionId) return [];
  let entries;
  try {
    entries = readdirSync(dirname(parentPath), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => join(dirname(parentPath), entry.name))
    .filter((path) => resolvePath(path) !== resolvePath(parentPath) && readSideParentSessionId(path) === parentSessionId)
    .sort();
}

function sideSessionMovePlan(sourceParentPath: string, targetParentPath: string, parentSessionId: string): SideSessionMove[] {
  return listSideSessionFiles(sourceParentPath, parentSessionId).map((sourcePath) => ({
    sourcePath,
    targetPath: join(dirname(targetParentPath), basename(sourcePath)),
  }));
}

function moveSideSessionFiles(
  sourceParentPath: string,
  targetParentPath: string,
  destination: boolean | "deleted",
): void {
  const parentSessionId = readSessionId(targetParentPath) ?? readSessionId(sourceParentPath);
  if (!parentSessionId) return;
  for (const { sourcePath, targetPath } of sideSessionMovePlan(sourceParentPath, targetParentPath, parentSessionId)) {
    if (!existsSync(sourcePath)) {
      if (existsSync(targetPath)) continue;
      throw new Error(`Side session file not found: ${sourcePath}`);
    }
    movePiSessionFile(sourcePath, destination, [], false, {
      sourceParentPath,
      targetParentPath,
    });
  }
}

export function sessionArchiveFiles(filePath: string, parentSessionId?: string): string[] {
  const sideFiles = listSideSessionFiles(filePath, parentSessionId);
  return [
    filePath,
    ...listSessionFiles(filePath.replace(/\.jsonl$/, "")),
    ...sideFiles.flatMap((sidePath) => [sidePath, ...listSessionFiles(sidePath.replace(/\.jsonl$/, ""))]),
  ];
}

const RECENT_SESSION_WRITE_GUARD_MS = 60_000;

interface SessionArchiveMoveState {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  ino: number;
}

declare global {
  var __piSessionArchiveMoveStates: Map<string, SessionArchiveMoveState> | undefined;
}

const SESSION_ARCHIVE_MOVE_STATE_MAX_ENTRIES = 2_000;

function getSessionArchiveMoveStates(): Map<string, SessionArchiveMoveState> {
  if (!globalThis.__piSessionArchiveMoveStates) globalThis.__piSessionArchiveMoveStates = new Map();
  return globalThis.__piSessionArchiveMoveStates;
}

function rememberSessionArchiveMove(filePath: string): void {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return;
  }
  const states = getSessionArchiveMoveStates();
  states.set(resolvePath(filePath), {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino,
  });
  while (states.size > SESSION_ARCHIVE_MOVE_STATE_MAX_ENTRIES) {
    const oldest = states.keys().next().value;
    if (oldest === undefined) break;
    states.delete(oldest);
  }
}

function forgetSessionArchiveMove(filePath: string): void {
  getSessionArchiveMoveStates().delete(resolvePath(filePath));
}

export class SessionArchiveConflictError extends Error {
  readonly code = "session_archive_conflict";

  constructor(message: string) {
    super(message);
    this.name = "SessionArchiveConflictError";
  }
}

export function sessionFileWriteGuardRemainingMs(filePath: string): number {
  try {
    const stat = statSync(filePath);
    const key = resolvePath(filePath);
    const knownMove = getSessionArchiveMoveStates().get(key);
    if (knownMove) {
      const unchanged = knownMove.mtimeMs === stat.mtimeMs
        && knownMove.ctimeMs === stat.ctimeMs
        && knownMove.size === stat.size
        && knownMove.ino === stat.ino;
      if (unchanged) return 0;
      getSessionArchiveMoveStates().delete(key);
    }
    return Math.max(0, RECENT_SESSION_WRITE_GUARD_MS - (Date.now() - stat.mtimeMs));
  } catch {
    return 0;
  }
}

/**
 * External pi CLI instances do not expose a shared lease to Reader. Refuse a
 * recent write so an open session cannot be moved underneath its writer. A
 * successful Reader-owned move records the file signature so an unchanged
 * file does not impose another quiet window on an immediate round trip.
 * ponytail: fixed quiet window; replace with upstream cross-process lease when available.
 */
export function isSessionFileRecentlyChanged(filePath: string): boolean {
  return sessionFileWriteGuardRemainingMs(filePath) > 0;
}

interface SessionHeaderPatch {
  targetPath: string;
  content: string;
  previousContent: string;
}

function movedParentPath(
  parentPath: string,
  sourceParentPath: string,
  targetParentPath: string,
  sourceChildRoot: string,
  targetChildRoot: string,
): string | undefined {
  if (!isAbsolute(parentPath)) return undefined;
  const resolved = parentPath.replace(/\\/g, "/");
  const sourceParent = sourceParentPath.replace(/\\/g, "/");
  if (resolved === sourceParent) return targetParentPath;
  if (isPathInside(resolved, sourceChildRoot)) {
    return join(targetChildRoot, relative(sourceChildRoot, resolved));
  }
  return undefined;
}

function collectSessionHeaderPatch(
  sourcePath: string,
  targetPath: string,
  sourceParentPath: string,
  targetParentPath: string,
): SessionHeaderPatch | undefined {
  let content: string;
  try {
    content = readFileSync(sourcePath, "utf8");
  } catch {
    return undefined;
  }
  const newline = content.indexOf("\n");
  const firstLine = (newline === -1 ? content : content.slice(0, newline)).replace(/\r$/, "");
  let header: { type?: string; parentSession?: string };
  try {
    header = JSON.parse(firstLine) as { type?: string; parentSession?: string };
  } catch {
    return undefined;
  }
  if (header.type !== "session" || header.parentSession !== sourceParentPath) return undefined;
  const rest = newline === -1 ? "\n" : content.slice(newline);
  return {
    targetPath,
    content: `${JSON.stringify({ ...header, parentSession: targetParentPath })}${rest}`,
    previousContent: content,
  };
}

function collectSessionHeaderPatches(
  sourceChildRoot: string,
  targetChildRoot: string,
  sourceParentPath: string,
  targetParentPath: string,
): SessionHeaderPatch[] {
  const patches: SessionHeaderPatch[] = [];
  for (const sourcePath of listSessionFiles(sourceChildRoot)) {
    let content: string;
    try {
      content = readFileSync(sourcePath, "utf8");
    } catch (error) {
      throw new SessionArchiveConflictError(`Cannot read child session header: ${sourcePath}: ${String(error)}`);
    }
    const newline = content.indexOf("\n");
    const firstLine = (newline === -1 ? content : content.slice(0, newline)).replace(/\r$/, "");
    let header: { type?: string; parentSession?: string };
    try {
      header = JSON.parse(firstLine) as { type?: string; parentSession?: string };
    } catch (error) {
      throw new SessionArchiveConflictError(`Cannot parse child session header: ${sourcePath}: ${String(error)}`);
    }
    if (header.type !== "session" || typeof header.parentSession !== "string") continue;
    const nextParent = movedParentPath(
      header.parentSession,
      sourceParentPath,
      targetParentPath,
      sourceChildRoot,
      targetChildRoot,
    );
    if (!nextParent || nextParent === header.parentSession) continue;
    const nextHeader = { ...header, parentSession: nextParent };
    const rest = newline === -1 ? "\n" : content.slice(newline);
    patches.push({
      targetPath: join(targetChildRoot, relative(sourceChildRoot, sourcePath)),
      content: `${JSON.stringify(nextHeader)}${rest}`,
      previousContent: content,
    });
  }
  return patches;
}

/** Upper bound for a post-move residue; larger non-session files stay fail-closed. */
const MAX_HEADERLESS_FRAGMENT_BYTES = 1024 * 1024;

/**
 * True when the file is a headerless fragment of Pi session entries: it never
 * begins with a `session` header, yet every non-empty line is a JSON entry.
 *
 * A writer that still holds the pre-move path can append after the file has
 * been moved away, which recreates the old path holding only the entries
 * written since. That fragment is residue of a completed move, not a second
 * copy of the session, so it must not deadlock the session's own move. Content
 * that is not recognizable session entries stays fail-closed.
 */
function isHeaderlessEntryFragment(filePath: string): boolean {
  const firstLine = readFirstLine(filePath);
  if (firstLine === undefined) return false;
  try {
    if ((JSON.parse(firstLine) as { type?: unknown }).type === "session") return false;
  } catch {
    return false;
  }
  // A residue only holds entries written after the move, so it is small. A
  // larger non-session file is not a residue; keep it fail-closed rather than
  // reading an unbounded file on this path.
  let content: string;
  try {
    const { size } = statSync(filePath);
    if (size > MAX_HEADERLESS_FRAGMENT_BYTES) return false;
    content = readFileSync(filePath, "utf8");
  } catch {
    return false;
  }
  const lines = content.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) return false;
  return lines.every((line) => {
    try {
      const entry = JSON.parse(line) as { type?: unknown } | null;
      return typeof entry === "object" && entry !== null && typeof entry.type === "string";
    } catch {
      return false;
    }
  });
}

export function readSessionId(filePath: string): string | undefined {
  try {
    const firstLine = readFirstLine(filePath);
    if (!firstLine) return undefined;
    const id = (JSON.parse(firstLine) as { id?: unknown }).id;
    return typeof id === "string" ? id : undefined;
  } catch {
    return undefined;
  }
}

function findSessionFilesById(root: string, sessionId: string): string[] {
  return listSessionFiles(root).filter((candidate) => readSessionId(candidate) === sessionId);
}

function duplicateSessionRelation(
  sourceContent: string,
  targetContent: string,
): "source-newer" | "target-newer" | "equal" | null {
  if (sourceContent === targetContent) return "equal";
  if (sourceContent.startsWith(targetContent) && targetContent.endsWith("\n")) return "source-newer";
  if (targetContent.startsWith(sourceContent) && sourceContent.endsWith("\n")) return "target-newer";
  return null;
}

function quarantineArchiveCollision(filePath: string, label: string): string {
  const backupDir = join(getPiSessionRoots().agentDir, "session-repair-backups", "archive-collisions");
  mkdirSync(backupDir, { recursive: true });
  const stem = `${Date.now()}-${process.pid}-${label}-${basename(filePath)}`;
  let backupPath = join(backupDir, stem);
  let suffix = 0;
  while (existsSync(backupPath)) backupPath = join(backupDir, `${stem}-${++suffix}`);
  renameSync(filePath, backupPath);
  return backupPath;
}

function reconcileDuplicateSessionFile(sourcePath: string, targetPath: string): string {
  let sourceContent: string;
  let targetContent: string;
  try {
    sourceContent = readFileSync(sourcePath, "utf8");
    targetContent = readFileSync(targetPath, "utf8");
  } catch {
    throw new SessionArchiveConflictError(`Cannot safely compare duplicate session files: ${sourcePath} / ${targetPath}`);
  }

  const relation = duplicateSessionRelation(sourceContent, targetContent);
  if (relation === null) {
    throw new SessionArchiveConflictError(`Duplicate session files diverge: ${sourcePath} / ${targetPath}`);
  }
  if (relation === "source-newer") {
    const oldTarget = quarantineArchiveCollision(targetPath, "stale-target");
    try {
      renameSync(sourcePath, targetPath);
      forgetSessionArchiveMove(sourcePath);
      rememberSessionArchiveMove(targetPath);
    } catch (error) {
      try { renameSync(oldTarget, targetPath); } catch { /* preserve original error */ }
      throw error;
    }
    return targetPath;
  }

  // Target already contains same or newer complete JSONL. Preserve redundant
  // source in repair backup instead of deleting it, then keep one live copy.
  quarantineArchiveCollision(sourcePath, relation === "equal" ? "duplicate-source" : "stale-source");
  return targetPath;
}

/** Read every member, including side sessions' descendant trees, while lifecycle leases are held. */
export function readSessionArchiveMembers(parentPath: string, parentId: string): Map<string, string> {
  const members = new Map<string, string>();
  for (const file of sessionArchiveFiles(parentPath, parentId)) {
    try {
      if (!lstatSync(file).isFile()) throw new SessionArchiveConflictError(`Session is not a regular file: ${file}`);
    } catch (error) {
      if (file === parentPath && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const id = readSessionId(file);
    if (!id || (file === parentPath && id !== parentId)) throw new SessionArchiveConflictError(`Session identity is unavailable: ${file}`);
    members.set(file, id);
  }
  return members;
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function archiveEntryExists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function archiveFileDigest(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null);
      if (!bytes) break;
      hash.update(buffer.subarray(0, bytes));
    }
  } finally { closeSync(fd); }
  return hash.digest("hex");
}

function archiveWriterSidecars(manifest: Pick<ArchiveIntentManifest, "members">, location: "source" | "target"): Set<string> {
  const ignored = new Set<string>();
  for (const member of manifest.members) {
    const base = `${location === "source" ? member.sourcePath : member.targetPath}.writer.sqlite`;
    for (const suffix of ["", "-journal", "-wal", "-shm"]) ignored.add(base + suffix);
  }
  return ignored;
}

function archiveTreeDigest(root: string, ignored: Set<string>, expectedFiles = new Map<string, string>()): string {
  const pending = [root];
  const entries: string[][] = [];
  while (pending.length) {
    const directory = pending.pop()!;
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (ignored.has(path)) continue;
      const stat = lstatSync(path);
      const rel = relative(root, path);
      if (stat.isDirectory()) {
        entries.push([rel, "directory", String(stat.mode & 0o777)]);
        pending.push(path);
      } else if (stat.isFile()) {
        entries.push([rel, "file", String(stat.mode & 0o777), expectedFiles.get(path) ?? archiveFileDigest(path)]);
      } else if (stat.isSymbolicLink()) {
        entries.push([rel, "symlink", readlinkSync(path)]);
      } else {
        throw new SessionArchiveConflictError(`Archive tree contains an unsupported file type: ${path}`);
      }
    }
  }
  entries.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return sha256(JSON.stringify(entries));
}

/** Capture the complete session family before a recoverable archive move. */
export function prepareArchiveManifest(sourcePath: string, targetPath: string): ArchiveIntentManifest {
  const roots = getPiSessionRoots();
  const rel = getRelativePathIfInside(sourcePath, roots.sessionsDir);
  if (!rel || resolvePath(targetPath) !== resolvePath(join(roots.archivedSessionsDir, rel))) {
    throw new SessionArchiveConflictError("Archive source and target do not describe the same session");
  }
  const parentId = readSessionId(sourcePath);
  if (!parentId) throw new SessionArchiveConflictError("Archive parent identity is unavailable");
  const members = readSessionArchiveMembers(sourcePath, parentId);
  const sides = sideSessionMovePlan(sourcePath, targetPath, parentId);
  const patches = new Map<string, SessionHeaderPatch>();
  const treePaths: Array<{ sourcePath: string; targetPath: string }> = [];
  for (const root of [{ sourcePath, targetPath }, ...sides]) {
    if (archiveEntryExists(root.targetPath)) throw new SessionArchiveConflictError("Archive target already exists");
    if (root.sourcePath !== sourcePath) {
      const patch = collectSessionHeaderPatch(root.sourcePath, root.targetPath, sourcePath, targetPath);
      if (patch) patches.set(root.targetPath, patch);
    }
    const sourceTree = root.sourcePath.replace(/\.jsonl$/, "");
    const targetTree = root.targetPath.replace(/\.jsonl$/, "");
    if (!archiveEntryExists(sourceTree)) continue;
    if (!isRealDirectory(sourceTree)) throw new SessionArchiveConflictError("Archive child tree is not a directory");
    if (!hasPersistentSessionFiles(sourceTree)) {
      if (!isIgnorableWriterResidue(sourceTree)) throw new SessionArchiveConflictError("Archive child tree contains unclassified data");
      continue;
    }
    if (archiveEntryExists(targetTree)) throw new SessionArchiveConflictError("Archive child tree target is not empty");
    treePaths.push({ sourcePath: sourceTree, targetPath: targetTree });
    for (const patch of collectSessionHeaderPatches(sourceTree, targetTree, root.sourcePath, root.targetPath)) patches.set(patch.targetPath, patch);
  }
  const entries = [...members].map(([path, id]) => {
    const memberRel = getRelativePathIfInside(path, roots.sessionsDir);
    if (!memberRel) throw new SessionArchiveConflictError("Archive member is outside the active session root");
    const target = join(roots.archivedSessionsDir, memberRel);
    if (archiveEntryExists(target)) throw new SessionArchiveConflictError("Archive member target already exists");
    const original = readFileSync(path);
    const patch = patches.get(target);
    if (patch && !Buffer.from(patch.previousContent, "utf8").equals(original)) throw new SessionArchiveConflictError("Archive member changed while preparing its manifest");
    return { id, sourcePath: path, targetPath: target, sourceSha256: sha256(original), targetSha256: sha256(patch?.content ?? original) };
  });
  const ignored = archiveWriterSidecars({ members: entries }, "source");
  const sourceFiles = new Map(entries.map((member) => [member.sourcePath, member.sourceSha256]));
  const targetFiles = new Map(entries.map((member) => [member.sourcePath, member.targetSha256]));
  const trees = treePaths.map((tree) => ({
    ...tree,
    sourceSha256: archiveTreeDigest(tree.sourcePath, ignored, sourceFiles),
    targetSha256: archiveTreeDigest(tree.sourcePath, ignored, targetFiles),
  }));
  return { sourcePath, targetPath, members: entries, trees };
}

/** Recheck the original family or its target without guessing about partial moves. */
export function verifyArchiveManifest(manifest: ArchiveIntentManifest, location: "source" | "target"): boolean {
  const roots = getPiSessionRoots();
  const rel = getRelativePathIfInside(manifest.sourcePath, roots.sessionsDir);
  if (!rel || resolvePath(manifest.targetPath) !== resolvePath(join(roots.archivedSessionsDir, rel))) return false;
  for (const member of manifest.members) {
    const memberRel = getRelativePathIfInside(member.sourcePath, roots.sessionsDir);
    if (!memberRel || resolvePath(member.targetPath) !== resolvePath(join(roots.archivedSessionsDir, memberRel))) return false;
    const path = location === "source" ? member.sourcePath : member.targetPath;
    const opposite = location === "source" ? member.targetPath : member.sourcePath;
    try {
      const oppositeTree = opposite.replace(/\.jsonl$/, "");
      if (archiveEntryExists(opposite) || (archiveEntryExists(oppositeTree) && !isIgnorableWriterResidue(oppositeTree))
        || !lstatSync(path).isFile() || readSessionId(path) !== member.id
        || sha256(readFileSync(path)) !== (location === "source" ? member.sourceSha256 : member.targetSha256)) return false;
    } catch { return false; }
  }
  for (const tree of manifest.trees) {
    const treeRel = getRelativePathIfInside(tree.sourcePath, roots.sessionsDir);
    if (!treeRel || resolvePath(tree.targetPath) !== resolvePath(join(roots.archivedSessionsDir, treeRel))) return false;
    const path = location === "source" ? tree.sourcePath : tree.targetPath;
    const opposite = location === "source" ? tree.targetPath : tree.sourcePath;
    if (!isRealDirectory(path) || (archiveEntryExists(opposite) && !isIgnorableWriterResidue(opposite))) return false;
    try {
      if (archiveTreeDigest(path, archiveWriterSidecars(manifest, location)) !== (location === "source" ? tree.sourceSha256 : tree.targetSha256)) return false;
    } catch { return false; }
  }
  const parent = manifest.members.find((member) => member.sourcePath === manifest.sourcePath && member.targetPath === manifest.targetPath);
  if (!parent) return false;
  try {
    const current = readSessionArchiveMembers(location === "source" ? manifest.sourcePath : manifest.targetPath, parent.id);
    const opposite = readSessionArchiveMembers(location === "source" ? manifest.targetPath : manifest.sourcePath, parent.id);
    return opposite.size === 0 && current.size === manifest.members.length
      && manifest.members.every((member) => current.get(location === "source" ? member.sourcePath : member.targetPath) === member.id);
  } catch { return false; }
}

function syncArchivePath(path: string, directory = false): void {
  // shortcut: Windows has no portable directory fsync; file contents are still flushed, and the journal remains the recovery source.
  if (directory && process.platform === "win32") return;
  const fd = openSync(path, directory ? directoryOpenMode() : process.platform === "win32" ? "r+" : "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Flush the verified family and both directory chains before recording success. */
export function syncArchiveManifest(manifest: ArchiveIntentManifest): void {
  const roots = getPiSessionRoots();
  const files = new Set(manifest.members.map((member) => member.targetPath));
  const treeDirectories: string[] = [];
  for (const tree of manifest.trees) {
    const pending = [tree.targetPath];
    while (pending.length) {
      const current = pending.pop()!;
      treeDirectories.push(current);
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name);
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile()) files.add(path);
        else if (!entry.isSymbolicLink()) throw new SessionArchiveConflictError("Archive tree contains an unsupported file type");
      }
    }
  }
  if (process.platform === "darwin") {
    // macOS fsync alone does not flush drive caches across power loss.
    const script = [
      "import fcntl,json,os,stat,sys",
      "for path in json.load(sys.stdin):",
      " fd=os.open(path,os.O_RDONLY | os.O_NOFOLLOW)",
      " try:",
      "  if not stat.S_ISREG(os.fstat(fd).st_mode): raise RuntimeError('not a regular file')",
      "  fcntl.fcntl(fd,fcntl.F_FULLFSYNC)",
      " finally: os.close(fd)",
    ].join("\n");
    const result = spawnSync("/usr/bin/python3", ["-B", "-c", script], {
      cwd: "/", env: { NODE_ENV: process.env.NODE_ENV ?? "production", PYTHONIOENCODING: "utf-8" }, input: JSON.stringify([...files]), encoding: "utf8", timeout: 120_000,
    });
    if (result.error || result.status !== 0) throw new SessionArchiveConflictError(`Archive full sync failed: ${String(result.error ?? result.stderr).slice(0, 1_000)}`);
  } else {
    for (const file of files) syncArchivePath(file);
  }
  for (const directory of treeDirectories.reverse()) syncArchivePath(directory, true);
  const directories = new Set<string>();
  for (const [path, root] of [[manifest.sourcePath, roots.sessionsDir], [manifest.targetPath, roots.archivedSessionsDir]] as const) {
    let directory = dirname(path);
    while (isPathInside(directory, root)) { directories.add(directory); directory = dirname(directory); }
    directories.add(root);
  }
  for (const directory of directories) syncArchivePath(directory, true);
}

/** Verify archive move completed without leaving an active-path residue. */
export function verifySessionMove(sourcePath: string, targetPath: string): void {
  if (existsSync(sourcePath)) {
    throw new SessionArchiveConflictError(`Session source reappeared during archive: ${sourcePath}`);
  }
  if (!existsSync(targetPath)) {
    throw new Error(`Session archive target missing after move: ${targetPath}`);
  }
}

/** Direct sibling rewrite captured by the parent delete transaction. */
export type SessionReparentChange = {
  path: string;
  originalContent: string;
  nextContent: string;
};

/** Permanently remove parent session and its filesystem-owned child tree as one guarded operation. */
export function deletePiSessionTree(
  filePath: string,
  siblingChanges: readonly SessionReparentChange[] = [],
): { deleted: true; cleanupPending?: string } {
  const childRoot = join(dirname(filePath), basename(filePath, ".jsonl"));
  const childExists = existsSync(childRoot);
  if (childExists && !isRealDirectory(childRoot)) {
    throw new Error(`Session child path exists but is not a directory: ${childRoot}`);
  }
  if (!lstatSync(filePath).isFile()) throw new Error("Session parent must be a regular file");
  // ponytail: O(tree + sibling bytes) private backup; use filesystem snapshots if large trees make copies costly.
  const recoveryRoot = join(getPiSessionRoots().agentDir, "session-repair-backups", "permanent-delete");
  mkdirSync(recoveryRoot, { recursive: true, mode: 0o700 });
  const recovery = mkdtempSync(join(recoveryRoot, "delete-"));
  const backup = join(recovery, "backup");
  // Only backups cross filesystems. Original detachment and rollback replacement
  // must both remain on the source volume.
  let sourceStage: string | undefined;
  let detached: string;
  const siblingBackup = join(backup, "siblings");
  const sideSessionBackup = join(backup, "side-sessions");
  const copyOptions = { recursive: true, dereference: false, verbatimSymlinks: true, errorOnExist: true, force: false };
  mkdirSync(backup, { mode: 0o700 });

  const sideSessionPaths = listSideSessionFiles(filePath);
  const siblingManifest: Array<{ path: string; slot: string }> = [];
  const sideSessionManifest: Array<{ path: string; slot: string }> = [];
  const restoreSiblings = () => {
    for (const { path, slot } of siblingManifest) {
      if (existsSync(path) && !lstatSync(path).isFile()) {
        throw new Error(`Sibling path is not a regular file: ${path}`);
      }
      writeFileSync(path, readFileSync(join(siblingBackup, slot), "utf8"));
    }
  };
  const restoreSideSessions = () => {
    for (const { path, slot } of sideSessionManifest) {
      if (existsSync(path) && !lstatSync(path).isFile()) {
        throw new Error(`Side session path is not a regular file: ${path}`);
      }
      if (!existsSync(path)) cpSync(join(sideSessionBackup, slot), path, copyOptions);
    }
  };

  try {
    cpSync(filePath, join(backup, "session.jsonl"), copyOptions);
    if (childExists) cpSync(childRoot, join(backup, "children"), copyOptions);
    for (const [index, change] of siblingChanges.entries()) {
      if (dirname(change.path) !== dirname(filePath)) {
        throw new Error(`Sibling path is outside the parent session directory: ${change.path}`);
      }
      if (!lstatSync(change.path).isFile()) {
        throw new Error(`Sibling path is not a regular file: ${change.path}`);
      }
      if (readFileSync(change.path, "utf8") !== change.originalContent) {
        throw new Error(`Sibling changed during delete preparation: ${change.path}`);
      }
      mkdirSync(siblingBackup, { recursive: true, mode: 0o700 });
      const slot = `${index}.jsonl`;
      writeFileSync(join(siblingBackup, slot), change.originalContent, { mode: 0o600 });
      siblingManifest.push({ path: change.path, slot });
    }
    if (siblingManifest.length > 0) {
      writeFileSync(join(siblingBackup, "manifest.json"), JSON.stringify(siblingManifest), { mode: 0o600 });
    }
    for (const [index, sidePath] of sideSessionPaths.entries()) {
      if (dirname(sidePath) !== dirname(filePath)) {
        throw new Error(`Side session path is outside the parent session directory: ${sidePath}`);
      }
      if (!lstatSync(sidePath).isFile()) {
        throw new Error(`Side session path is not a regular file: ${sidePath}`);
      }
      mkdirSync(sideSessionBackup, { recursive: true, mode: 0o700 });
      const slot = `${index}.jsonl`;
      cpSync(sidePath, join(sideSessionBackup, slot), copyOptions);
      sideSessionManifest.push({ path: sidePath, slot });
    }
    if (sideSessionManifest.length > 0) {
      writeFileSync(join(sideSessionBackup, "manifest.json"), JSON.stringify(sideSessionManifest), { mode: 0o600 });
    }
  } catch (error) {
    throw new Error(`Delete backup failed; original unchanged; recovery=${recovery}: ${String(error)}`);
  }

  try {
    sourceStage = mkdtempSync(join(dirname(filePath), ".reader-delete-"));
    detached = join(sourceStage, "detached");
    mkdirSync(detached, { mode: 0o700 });
    writeFileSync(join(recovery, "manifest.json"), JSON.stringify({
      version: 1, sessionFile: filePath, childRoot, sourceStage, backup,
    }), { mode: 0o600 });
  } catch (error) {
    throw new Error(`Delete preparation failed; originals unchanged; complete backup=${backup}; staging=${sourceStage ?? "not-created"}: ${String(error)}`);
  }
  let parentMoved = false;
  let childrenMoved = false;
  try {
    for (const change of siblingChanges) writeFileSync(change.path, change.nextContent);
    renameSync(filePath, join(detached, "session.jsonl"));
    parentMoved = true;
    if (childExists) {
      renameSync(childRoot, join(detached, "children"));
      childrenMoved = true;
    }
    if (sideSessionManifest.length > 0) {
      const detachedSideSessions = join(detached, "side-sessions");
      mkdirSync(detachedSideSessions, { recursive: true, mode: 0o700 });
      for (const { path, slot } of sideSessionManifest) renameSync(path, join(detachedSideSessions, slot));
    }
    rmSync(detached, { recursive: true, force: false });
  } catch (error) {
    const restoreErrors: string[] = [];
    try {
      restoreSiblings();
    } catch (restoreError) {
      restoreErrors.push(`siblings: ${String(restoreError)}`);
    }
    try {
      restoreSideSessions();
    } catch (restoreError) {
      restoreErrors.push(`side-sessions: ${String(restoreError)}`);
    }
    try {
      // Never restore a possibly partially removed detached tree. Keep complete backup on every failure.
      const restore = join(sourceStage, "restore");
      cpSync(backup, restore, copyOptions);
      if (childrenMoved) {
        if (existsSync(childRoot)) throw new Error("Child path reappeared during delete");
        renameSync(join(restore, "children"), childRoot);
      }
      if (parentMoved) {
        if (existsSync(filePath)) throw new Error("Parent path reappeared during delete");
        renameSync(join(restore, "session.jsonl"), filePath);
      }
    } catch (restoreError) {
      restoreErrors.push(`tree: ${String(restoreError)}`);
    }
    if (restoreErrors.length > 0) {
      throw new Error(`Delete failed; restore failed; complete backup=${backup}; staging=${sourceStage}: ${String(error)}; ${restoreErrors.join("; ")}`);
    }
    throw new Error(`Delete failed; originals restored; complete backup=${backup}; staging=${sourceStage}: ${String(error)}`);
  }
  try {
    rmSync(sourceStage, { recursive: true, force: false });
  } catch {
    // Keep the manifest/complete backup while source-volume cleanup is pending.
    return { deleted: true, cleanupPending: sourceStage };
  }
  try {
    rmSync(recovery, { recursive: true, force: false });
    return { deleted: true };
  } catch {
    return { deleted: true, cleanupPending: recovery };
  }
}

/** The writer sidecar is runtime coordination, not a persisted child transcript. */
const SESSION_WRITER_SIDECAR = "session.jsonl.writer.sqlite";
const SESSION_WRITER_SIDECAR_NAMES = new Set([
  SESSION_WRITER_SIDECAR,
  `${SESSION_WRITER_SIDECAR}-journal`,
  `${SESSION_WRITER_SIDECAR}-wal`,
  `${SESSION_WRITER_SIDECAR}-shm`,
]);

function hasPersistentSessionFiles(root: string): boolean {
  return existsSync(root) && isRealDirectory(root) && listSessionFiles(root).length > 0;
}

function isIgnorableWriterResidue(path: string): boolean {
  let stat;
  try { stat = lstatSync(path); } catch { return false; }
  if (stat.isSymbolicLink()) return false;
  if (stat.isFile()) return SESSION_WRITER_SIDECAR_NAMES.has(basename(path));
  if (!stat.isDirectory()) return false;
  let entries;
  try { entries = readdirSync(path, { withFileTypes: true }); } catch { return false; }
  return entries.every((entry) => isIgnorableWriterResidue(join(path, entry.name)));
}

function assertMergeableChildRoot(root: string, label: string, targetCollision = false): void {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); }
  catch { throw new SessionArchiveConflictError(`Cannot inspect ${label} child tree: ${root}`); }
  const reject = (entryPath: string) => {
    throw new SessionArchiveConflictError(targetCollision
      ? `Session child ${label} target already exists: ${root}`
      : `Unexpected ${label} child residue: ${entryPath}`);
  };
  for (const entry of entries) {
    const entryPath = join(root, entry.name);
    if (entry.isSymbolicLink()) reject(entryPath);
    if (entry.isDirectory()) {
      if (hasPersistentSessionFiles(entryPath) || isIgnorableWriterResidue(entryPath)) continue;
      reject(entryPath);
    } else if (!isIgnorableWriterResidue(entryPath)) {
      reject(entryPath);
    }
  }
}

interface MovedChildEntry {
  sourcePath: string;
  targetPath: string;
}

function isWindowsDirectoryRenameError(error: unknown): boolean {
  return process.platform === "win32" && (error as NodeJS.ErrnoException)?.code === "EPERM";
}

function moveChildRootWithWindowsFallback(sourceRoot: string, targetRoot: string): void {
  if (process.platform !== "win32") {
    renameSync(sourceRoot, targetRoot);
    return;
  }
  mkdirSync(targetRoot, { recursive: false });
  const moveEntries = (source: string, target: string): void => {
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      if (!entry.isDirectory() && [SESSION_WRITER_SIDECAR, `${SESSION_WRITER_SIDECAR}-journal`, `${SESSION_WRITER_SIDECAR}-wal`, `${SESSION_WRITER_SIDECAR}-shm`].includes(entry.name)) continue;
      const sourcePath = join(source, entry.name);
      const targetPath = join(target, entry.name);
      if (entry.isDirectory()) {
        if (process.platform !== "win32") {
          renameSync(sourcePath, targetPath);
          continue;
        }
        mkdirSync(targetPath, { recursive: false });
        moveEntries(sourcePath, targetPath);
        if (readdirSync(sourcePath).length === 0) rmdirSync(sourcePath);
      } else {
        renameSync(sourcePath, targetPath);
      }
    }
  };
  moveEntries(sourceRoot, targetRoot);
  if (readdirSync(sourceRoot).length === 0) rmdirSync(sourceRoot);
}

/**
 * Merge disjoint persisted child runs left by a legacy child-only move. A
 * child run that exists on both sides is ambiguous and remains fail-closed;
 * writer sidecars alone are ignored because they are not session history.
 */
function mergeExistingChildRoot(
  sourceRoot: string,
  targetRoot: string,
  targetLabel: string,
  moved: MovedChildEntry[],
): void {
  if (!isRealDirectory(sourceRoot) || !isRealDirectory(targetRoot)) {
    throw new SessionArchiveConflictError(`Session child ${targetLabel} target is not a directory: ${targetRoot}`);
  }
  if (!hasPersistentSessionFiles(sourceRoot)) {
    assertMergeableChildRoot(sourceRoot, "source");
    assertMergeableChildRoot(targetRoot, targetLabel, true);
    return;
  }
  assertMergeableChildRoot(sourceRoot, "source");
  assertMergeableChildRoot(targetRoot, targetLabel, true);
  for (const entry of readdirSync(sourceRoot, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
    const sourcePath = join(sourceRoot, entry.name);
    if (!entry.isDirectory() || !hasPersistentSessionFiles(sourcePath)) continue;
    const targetPath = join(targetRoot, entry.name);
    if (existsSync(targetPath)) {
      if (!isRealDirectory(targetPath)) {
        throw new SessionArchiveConflictError(`Session child ${targetLabel} target already exists: ${targetPath}`);
      }
      mergeExistingChildRoot(sourcePath, targetPath, targetLabel, moved);
      continue;
    }
    renameSync(sourcePath, targetPath);
    // Record each rename immediately so a later conflict can roll it back.
    moved.push({ sourcePath, targetPath });
  }
}

/** Move a Pi session jsonl and its parent-owned persistent child session tree. */
export function movePiSessionFile(
  filePath: string,
  destination: boolean | "deleted",
  siblingChanges: readonly SessionReparentChange[] = [],
  includeSideSessions = true,
  parentLink?: SessionParentLinkRewrite,
): string {
  const { sessionsDir, archivedSessionsDir, deletedSessionsDir } = getPiSessionRoots();
  let targetRoot = sessionsDir;
  if (destination === "deleted") targetRoot = deletedSessionsDir;
  else if (destination) targetRoot = archivedSessionsDir;
  const targetLabel = destination === "deleted" ? "deleted" : "archive";
  const roots = [
    { dirPath: sessionsDir, isTarget: destination === false },
    { dirPath: archivedSessionsDir, isTarget: destination === true },
    { dirPath: deletedSessionsDir, isTarget: destination === "deleted" },
  ];
  for (const root of roots) {
    const rel = getRelativePathIfInside(filePath, root.dirPath);
    if (rel == null) continue;
    if (root.isTarget) {
      if (includeSideSessions) {
        const sourceRoots = root.dirPath === deletedSessionsDir
          ? [sessionsDir, archivedSessionsDir]
          : [root.dirPath === sessionsDir ? archivedSessionsDir : sessionsDir];
        for (const sourceRoot of sourceRoots) {
          moveSideSessionFiles(join(sourceRoot, rel), filePath, destination);
        }
      }
      return filePath;
    }
    const targetPath = join(targetRoot, rel);
    const sourceChildRoot = join(dirname(filePath), basename(filePath, ".jsonl"));
    const sourceChildRootExists = existsSync(sourceChildRoot);
    if (sourceChildRootExists && !isRealDirectory(sourceChildRoot)) {
      throw new Error(`Session child path exists but is not a directory: ${sourceChildRoot}`);
    }
    const targetChildRoot = join(dirname(targetPath), basename(targetPath, ".jsonl"));
    const targetChildRootExists = existsSync(targetChildRoot);
    if (targetChildRootExists && !isRealDirectory(targetChildRoot)) {
      throw new Error(`Session child ${targetLabel} target is not a directory: ${targetChildRoot}`);
    }
    const sourceChildHasPersistentFiles = hasPersistentSessionFiles(sourceChildRoot);
    const targetChildHasPersistentFiles = hasPersistentSessionFiles(targetChildRoot);
    if (!existsSync(filePath)) {
      if (existsSync(targetPath)) {
        if (includeSideSessions) moveSideSessionFiles(filePath, targetPath, destination);
        return targetPath;
      }
      throw new Error(`Session file not found: ${filePath}`);
    }
    const sessionId = readSessionId(filePath);
    const sideMoves = includeSideSessions && sessionId
      ? sideSessionMovePlan(filePath, targetPath, sessionId)
      : [];
    const sourceLocation: boolean | "deleted" = root.dirPath === deletedSessionsDir
      ? "deleted"
      : root.dirPath === archivedSessionsDir;
    if (sessionId) {
      const otherTargetPaths = findSessionFilesById(targetRoot, sessionId)
        .filter((candidate) => candidate !== targetPath);
      if (otherTargetPaths.length > 0) {
        throw new SessionArchiveConflictError(
          `Session ${targetLabel} target has duplicate ID ${sessionId}: ${otherTargetPaths.join(", ")}`,
        );
      }
    }
    if (existsSync(targetPath)) {
      // A retry may arrive after another process completed the move. For a
      // genuine duplicate, reconcile only unbranched files whose JSONL is
      // identical or a complete prefix; divergent data remains fail-closed.
      //
      // Exception: a completed move can leave a headerless entry fragment on
      // the path it moved away from. That residue is preserved in the repair
      // backup and must not block the session's own move in either direction.
      const sourceIsFragment = isHeaderlessEntryFragment(filePath);
      const targetIsFragment = isHeaderlessEntryFragment(targetPath);
      if (targetIsFragment !== sourceIsFragment) {
        if (targetIsFragment) {
          // The move has not happened yet, or its target was recreated by a
          // late writer. Preserve the residue and continue with the session.
          quarantineArchiveCollision(targetPath, "stale-fragment");
        } else if (!sourceChildHasPersistentFiles || targetChildHasPersistentFiles) {
          // The move already completed; preserve the residue and settle on the
          // path that still holds the session. A persisted child tree at the
          // target proves the bundle move completed; writer sidecars alone do
          // not make the move ambiguous.
          quarantineArchiveCollision(filePath, "stale-fragment");
          if (includeSideSessions) moveSideSessionFiles(filePath, targetPath, destination);
          return targetPath;
        } else {
          throw new SessionArchiveConflictError(`Session child ${targetLabel} target already exists: ${targetChildRoot}`);
        }
      } else if (sourceIsFragment && targetIsFragment) {
        // Neither side is a session: do not guess which residue is the real content.
        throw new SessionArchiveConflictError(`Session ${targetLabel} target already exists: ${targetPath}`);
      } else if (sourceChildHasPersistentFiles || targetChildHasPersistentFiles) {
        throw new SessionArchiveConflictError(`Session child ${targetLabel} target already exists: ${targetChildRoot}`);
      } else {
        const reconciled = reconcileDuplicateSessionFile(filePath, targetPath);
        if (includeSideSessions) moveSideSessionFiles(filePath, targetPath, destination);
        return reconciled;
      }
    }

    for (const change of siblingChanges) {
      if (dirname(change.path) !== dirname(filePath)) {
        throw new Error(`Sibling path is outside the parent session directory: ${change.path}`);
      }
      if (!lstatSync(change.path).isFile()) {
        throw new Error(`Sibling path is not a regular file: ${change.path}`);
      }
      if (readFileSync(change.path, "utf8") !== change.originalContent) {
        throw new SessionArchiveConflictError(`Sibling changed during session move preparation: ${change.path}`);
      }
    }
    const parentLinkPatch = parentLink
      ? collectSessionHeaderPatch(filePath, targetPath, parentLink.sourceParentPath, parentLink.targetParentPath)
      : undefined;
    const patches = [
      ...(parentLinkPatch ? [parentLinkPatch] : []),
      ...(sourceChildHasPersistentFiles
        ? collectSessionHeaderPatches(sourceChildRoot, targetChildRoot, filePath, targetPath)
        : []),
      ...(targetChildHasPersistentFiles
        ? collectSessionHeaderPatches(targetChildRoot, targetChildRoot, filePath, targetPath)
        : []),
    ];
    const appliedPatches: SessionHeaderPatch[] = [];
    const movedChildEntries: MovedChildEntry[] = [];
    const movedSideSessions: SideSessionMove[] = [];
    let parentMoved = false;
    let childMoved = false;
    try {
      for (const change of siblingChanges) {
        let currentContent: string;
        try { currentContent = readFileSync(change.path, "utf8"); }
        catch (error) { throw new SessionArchiveConflictError(`Sibling disappeared during session move: ${change.path}: ${String(error)}`); }
        if (currentContent !== change.originalContent) {
          throw new SessionArchiveConflictError(`Sibling changed during session move: ${change.path}`);
        }
        writeFileSync(change.path, change.nextContent);
      }
      mkdirSync(dirname(targetPath), { recursive: true });
      if (sourceChildHasPersistentFiles && targetChildRootExists) {
        mergeExistingChildRoot(sourceChildRoot, targetChildRoot, targetLabel, movedChildEntries);
      } else if (sourceChildHasPersistentFiles) {
        moveChildRootWithWindowsFallback(sourceChildRoot, targetChildRoot);
        childMoved = true;
      }
      renameSync(filePath, targetPath);
      parentMoved = true;
      for (const patch of patches) {
        let currentContent: string;
        try { currentContent = readFileSync(patch.targetPath, "utf8"); }
        catch (error) { throw new SessionArchiveConflictError(`Session changed during parent-link rewrite: ${patch.targetPath}: ${String(error)}`); }
        if (currentContent !== patch.previousContent) {
          throw new SessionArchiveConflictError(`Session changed during parent-link rewrite: ${patch.targetPath}`);
        }
        const file = lstatSync(patch.targetPath);
        if (!file.isFile() || file.nlink !== 1) throw new SessionArchiveConflictError(`Session header target is not an independent file: ${patch.targetPath}`);
        writePrivateFileAtomicSync(patch.targetPath, patch.content, file.mode & 0o777);
        appliedPatches.push(patch);
      }
      for (const sideMove of sideMoves) {
        if (!existsSync(sideMove.sourcePath)) {
          if (existsSync(sideMove.targetPath)) continue;
          throw new Error(`Side session file not found: ${sideMove.sourcePath}`);
        }
        const moved = movePiSessionFile(sideMove.sourcePath, destination, [], false, {
          sourceParentPath: filePath,
          targetParentPath: targetPath,
        });
        if (moved === sideMove.targetPath && !existsSync(sideMove.sourcePath)) movedSideSessions.push(sideMove);
      }
    } catch (error) {
      const sideRestoreErrors: string[] = [];
      for (const sideMove of [...movedSideSessions].reverse()) {
        try {
          movePiSessionFile(sideMove.targetPath, sourceLocation, [], false, {
            sourceParentPath: targetPath,
            targetParentPath: filePath,
          });
        } catch (restoreError) {
          sideRestoreErrors.push(String(restoreError));
        }
      }
      for (const change of siblingChanges) {
        try { writeFileSync(change.path, change.originalContent); } catch { /* best effort rollback */ }
      }
      for (const patch of appliedPatches) {
        try { writePrivateFileAtomicSync(patch.targetPath, patch.previousContent, lstatSync(patch.targetPath).mode & 0o777); } catch { /* best effort rollback */ }
      }
      for (const moved of [...movedChildEntries].reverse()) {
        try { renameSync(moved.targetPath, moved.sourcePath); } catch { /* preserve original error */ }
      }
      if (childMoved) {
        try { moveChildRootWithWindowsFallback(targetChildRoot, sourceChildRoot); } catch { /* preserve original error */ }
      }
      if (parentMoved) {
        try { renameSync(targetPath, filePath); } catch { /* preserve original error */ }
      }
      if (sideRestoreErrors.length > 0) {
        throw new Error(`Session move failed and side-session restore failed: ${String(error)}; ${sideRestoreErrors.join("; ")}`);
      }
      throw error;
    }
    forgetSessionArchiveMove(filePath);
    rememberSessionArchiveMove(targetPath);
    return targetPath;
  }
  throw new Error(`Session file is not under sessions, archived_sessions, or deleted_sessions: ${filePath}`);
}

/** Move a session bundle into TokenMonitor's recoverable deleted_sessions root. */
export function movePiSessionToDeleted(
  filePath: string,
  siblingChanges: readonly SessionReparentChange[] = [],
): string {
  return movePiSessionFile(filePath, "deleted", siblingChanges);
}

function tokenMonitorStorageDir(): string {
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "CodexTokenMonitor");
  }
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "CodexTokenMonitor");
  }
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "CodexTokenMonitor");
}

function tokenMonitorSessionId(filePath: string): string | undefined {
  return readSessionId(filePath) ?? basename(filePath, ".jsonl").match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1];
}

function setTokenMonitorLifecycleFlag(
  filePath: string,
  filename: string,
  enabled: boolean,
  storageDir: string,
): void {
  const stem = basename(filePath, ".jsonl");
  const sessionId = tokenMonitorSessionId(filePath);
  if (!sessionId) return;
  const metaPath = join(storageDir, filename);
  try {
    // Reader must work without TokenMonitor. Missing metadata means the
    // optional integration is absent, so do not create its storage here.
    if (!existsSync(metaPath)) return;
    withStateFileTransaction(metaPath, () => {
      if (!existsSync(metaPath)) return;
      const map = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, boolean>;
      if (!map || Array.isArray(map) || typeof map !== "object") return;
      if (stem !== sessionId) delete map[stem];
      if (enabled) Object.defineProperty(map, sessionId, { value: true, enumerable: true, writable: true, configurable: true });
      else delete map[sessionId];
      writePrivateFileAtomicSync(metaPath, `${JSON.stringify(map, null, 2)}\n`);
    });
  } catch {
    // ignore metadata failures
  }
}

/** Best-effort TokenMonitor metadata sync. Filesystem location is the source of truth. */
export function setTokenMonitorArchivedFlag(filePath: string, archived: boolean, storageDir = tokenMonitorStorageDir()): void {
  setTokenMonitorLifecycleFlag(filePath, "pi-token-window-monitor.archived.json", archived, storageDir);
}

/** Best-effort TokenMonitor deleted-state sync. Filesystem location is the source of truth. */
export function setTokenMonitorDeletedFlag(filePath: string, deleted: boolean, storageDir = tokenMonitorStorageDir()): void {
  setTokenMonitorLifecycleFlag(filePath, "pi-token-window-monitor.deleted.json", deleted, storageDir);
}

/** Clear stale optional lifecycle flags after a permanent session removal. */
export function clearTokenMonitorLifecycleFlags(filePath: string, storageDir = tokenMonitorStorageDir()): void {
  const stem = basename(filePath, ".jsonl");
  const sessionId = tokenMonitorSessionId(filePath);
  if (!sessionId) return;
  for (const filename of ["pi-token-window-monitor.archived.json", "pi-token-window-monitor.deleted.json"]) {
    const metaPath = join(storageDir, filename);
    try {
      if (!existsSync(metaPath)) continue;
      withStateFileTransaction(metaPath, () => {
        if (!existsSync(metaPath)) return;
        const map = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, boolean>;
        if (!map || Array.isArray(map) || typeof map !== "object") return;
        if (!Object.prototype.hasOwnProperty.call(map, stem) && !Object.prototype.hasOwnProperty.call(map, sessionId)) return;
        delete map[stem];
        delete map[sessionId];
        writePrivateFileAtomicSync(metaPath, `${JSON.stringify(map, null, 2)}\n`);
      });
    } catch {
      // Optional integration failure must never turn Reader deletion into an error.
    }
  }
}
