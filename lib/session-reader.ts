(globalThis as Record<string, unknown>).__piOriginalSessionManagerListAll ??= SessionManager.listAll;
import {
  SessionManager,
  buildContextEntries as piBuildContextEntries,
  buildSessionContext as piBuildSessionContext,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync, type BigIntStats } from "fs";
import { basename, isAbsolute, join, normalize as normalizePath, relative, resolve as resolvePath, sep } from "path";
import { getPiSessionRoots } from "./session-archive";
import { pruneOrphanedSubprojectAssignments } from "./subproject-state";
import type { AgentMessage, ImageContent, SessionEntry, SessionHeader, SessionInfo, SessionContext, SessionHistoryInfo, SubagentSessionStatus, TextContent } from "./types";
import type { SessionEntry as PiSessionEntry, SessionInfo as PiSessionInfo } from "@earendil-works/pi-coding-agent";
import { normalizeToolCalls } from "./normalize";
import { getThinkingPreview } from "./message-display";
import { projectIdentityKey } from "./project-identity";
import { sessionPathKey } from "./session-path";
import { readSubagentRun, SUBAGENT_META_TYPE } from "./subagents";
import { listSessionsIncremental, readSessionScan, type ScannedSessionInfo, type ScannedSessionIdentity } from "./session-list-scanner";
import {
  isPiSubagentSessionPath,
  matchesPiSubagentSessionPath,
  inferPiSubagentParentPathFromPath,
} from "./session-child-tree";
import { isHiddenRelation } from "./session-family";
import { listWorktrees, resolveProject, canonicalizeCaseOnlyPath, type ProjectInfo } from "./worktree";
import { samePath } from "./paths";
import { draftViewByTarget, latestQuestionAnalysisJobs, toQuestionAnalysisJobView, type QuestionAnalysisJobView, type QuestionDraftView } from "./question-analysis-jobs";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";
import { HISTORY_IMAGE_CACHE_VERSION } from "./session-history-media";
import { getSessionReadEntry, getSessionReadSnapshot, invalidateSessionReadCache } from "./session-read-cache";
import { sessionDisplayInputs, SESSION_DISPLAY_INPUT_CUSTOM_TYPE } from "./session-hover-preview";
import { sessionControlDisplayText } from "./session-control-display";
import { readSideRelation, sideFirstMessageEntryId, sideUserMessageCount } from "./side-session";

export { readSideRelation, sideFirstMessageEntryId, sideUserMessageCount };
export { readSubagentRun };

export { getAgentDir };

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SESSION_RELATION_MAX_BYTES = 256 * 1024;
const SESSION_RELATION_MAX_LINES = 2;
const SESSION_RESULT_MAX_BYTES = 256 * 1024;
const SESSION_TAIL_PROBE_MAX_BYTES = 64 * 1024;
const TAIL_OVERSIZED_LINE_MAX_BYTES = 4 * 1024 * 1024;

function readBoundedLines(filePath: string, maxBytes: number, maxLines: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let position = 0;
    let newlineCount = 0;
    let reachedEof = false;
    while (position < maxBytes && newlineCount < maxLines) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) { reachedEof = true; break; }
      position += bytesRead;
      const data = buffer.subarray(0, bytesRead);
      let end = data.length;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 0x0a) continue;
        newlineCount += 1;
        if (newlineCount === maxLines) { end = index + 1; break; }
      }
      chunks.push(data.subarray(0, end));
    }
    const source = Buffer.concat(chunks).toString("utf8");
    const lines = source.split("\n");
    if (!reachedEof && !source.endsWith("\n")) lines.pop();
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally { closeSync(fd); }
}

function findPreviousLineStart(fd: number, position: number, maxBytes: number): number | undefined {
  let cursor = position;
  let scanned = 0;
  while (cursor > 0 && scanned < maxBytes) {
    const length = Math.min(4096, cursor, maxBytes - scanned);
    cursor -= length;
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = readSync(fd, buffer, 0, length, cursor);
    if (bytesRead === 0) break;
    for (let index = bytesRead - 1; index >= 0; index -= 1) {
      if (buffer[index] === 0x0a) return cursor + index + 1;
    }
    scanned += bytesRead;
  }
  return cursor === 0 ? 0 : undefined;
}

function readBoundedTailLines(filePath: string, maxBytes: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const requestedStart = Math.max(0, fileSize - maxBytes);
    let start = requestedStart;
    let startsAtLineBoundary = start === 0;
    if (start > 0) {
      const previousByte = Buffer.allocUnsafe(1);
      readSync(fd, previousByte, 0, 1, start - 1);
      startsAtLineBoundary = previousByte[0] === 0x0a;
      if (!startsAtLineBoundary) {
        // Keep the tail bounded while allowing one oversized JSONL record to be parsed.
        const expandedStart = findPreviousLineStart(fd, start, TAIL_OVERSIZED_LINE_MAX_BYTES);
        if (expandedStart !== undefined) {
          start = expandedStart;
          startsAtLineBoundary = true;
        }
      }
    }
    const buffer = Buffer.allocUnsafe(fileSize - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    if (bytesRead === 0) return [];
    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (!startsAtLineBoundary) lines.shift();
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally { closeSync(fd); }
}

function safeIsoDate(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }
  return typeof value === "string" ? value : String(value ?? "");
}

function parseSessionEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try { return [JSON.parse(line) as SessionEntry]; } catch { return []; }
  });
}

function readSessionRelationEntries(filePath: string): SessionEntry[] {
  const prefix = parseSessionEntries(readBoundedLines(filePath, SESSION_RELATION_MAX_BYTES, SESSION_RELATION_MAX_LINES).slice(1));
  if (!prefix.some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE)) return prefix;
  return [...prefix, ...parseSessionEntries(readBoundedTailLines(filePath, SESSION_RESULT_MAX_BYTES))];
}

export function readLatestSessionEntryId(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  let lines: string[];
  try { lines = readBoundedTailLines(filePath, SESSION_TAIL_PROBE_MAX_BYTES); } catch { return undefined; }
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const entry = JSON.parse(lines[index]) as { type?: unknown; id?: unknown };
      if (entry.type !== "session" && typeof entry.id === "string" && entry.id) return entry.id;
    } catch { /* Ignore torn trailing lines and continue backward. */ }
  }
  return undefined;
}

export function resolveEffectiveParentSessionPath(
  filePath: string,
  explicitParentPath?: string,
): string | undefined {
  return explicitParentPath || inferPiSubagentParentPathFromPath(filePath, getPiSessionRoots());
}

interface ExternalParentInfo {
  cwd?: string;
  parentId?: string;
  path: string;
}

function resolveCandidateParentPath(parentId: string, childPath?: string): string | undefined {
  const cached = getCachedSessionPath(parentId);
  if (cached) return cached;
  if (!childPath) return undefined;
  let parentHeaderPath: string | undefined;
  try {
    const childHeader = readSessionHeader(childPath);
    const explicitParentPath = typeof childHeader?.parentSession === "string" && isAbsolute(childHeader.parentSession)
      ? childHeader.parentSession
      : undefined;
    parentHeaderPath = resolveEffectiveParentSessionPath(childPath, explicitParentPath);
  } catch {
    parentHeaderPath = resolveEffectiveParentSessionPath(childPath, undefined);
  }
  if (!parentHeaderPath) return undefined;
  const candidates = [parentHeaderPath, counterpartSessionPath(parentHeaderPath)]
    .filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    if (!sessionPathScope(candidate) || !existsSync(candidate)) continue;
    try {
      if (readSessionHeader(candidate)?.id === parentId) {
        cacheSessionPath(parentId, candidate);
        return candidate;
      }
    } catch { /* Ignore unreadable parent candidate and continue. */ }
  }
  return undefined;
}

function readExternalParentInfo(parentPath: string, parentId: string): ExternalParentInfo | null {
  let header: SessionHeader | null = null;
  try {
    header = readSessionHeader(parentPath);
  } catch {
    return null;
  }
  if (!header || header.id !== parentId) return null;

  let nextParentId: string | undefined;
  try {
    const entries = readSessionRelationEntries(parentPath);
    const subagent = readSubagentRun(entries, header.id, parentPath);
    if (subagent) {
      nextParentId = subagent.parentSessionId;
    } else {
      const side = readSideRelation(entries);
      if (side) {
        nextParentId = side.parentSessionId;
      } else {
        const effectiveParentPath = resolveEffectiveParentSessionPath(
          parentPath,
          typeof header.parentSession === "string" ? header.parentSession : undefined,
        );
        if (effectiveParentPath && matchesPiSubagentSessionPath(effectiveParentPath, parentPath, getPiSessionRoots())) {
          nextParentId = resolveParentSessionIdReadOnly(effectiveParentPath);
        }
      }
    }
  } catch { /* Ignore unreadable relation entries and keep header cwd. */ }

  return {
    cwd: header.cwd || undefined,
    parentId: nextParentId,
    path: parentPath,
  };
}

function projectMetadataFields(project: ProjectInfo | undefined): Partial<SessionInfo> {
  if (!project) return {};
  return {
    ...(project ? { isGit: project.isGit } : {}),
    ...(project?.branch ? { branch: project.branch } : {}),
    ...(project?.worktreePath ? { worktreePath: project.worktreePath } : {}),
    ...(project?.isWorktree
      ? {
          isWorktree: true,
          ...(project.branch ? { worktreeBranch: project.branch } : {}),
        }
      : {}),
  };
}

export async function attachSessionProjectInfo(sessions: SessionInfo[], projectSessionIds?: ReadonlySet<string>, identityRead?: SessionIdentityRead): Promise<SessionInfo[]> {
  const targetSessions = projectSessionIds
    ? sessions.filter((session) => projectSessionIds.has(session.id))
    : sessions;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const externalParents = new Map<string, ExternalParentInfo>();
  const fallbackPaths = new Map<string, Promise<string | null>>();

  const lookupExternalParent = async (parentId: string, childPath?: string): Promise<ExternalParentInfo | null> => {
    const cached = externalParents.get(parentId);
    if (cached) return cached;
    try {
      let parentPath = resolveCandidateParentPath(parentId, childPath);
      if (!parentPath) {
        let pending = fallbackPaths.get(parentId);
        if (!pending) {
          pending = identityRead ? identityRead.resolvePath(parentId) : resolveSessionPathReadOnly(parentId);
          fallbackPaths.set(parentId, pending);
        }
        parentPath = (await pending) ?? undefined;
      }
      if (!parentPath) return null;
      const resolved = externalParents.get(parentId);
      if (resolved?.path === parentPath) return resolved;
      const info = identityRead ? identityRead.readParent(parentPath, parentId) : readExternalParentInfo(parentPath, parentId);
      if (info) externalParents.set(parentId, info);
      return info;
    } catch {
      return null;
    }
  };

  const resolveHiddenAncestorCwd = async (session: SessionInfo): Promise<string | undefined> => {
    if (!isHiddenRelation(session.relation)) return undefined;
    let currentId: string | undefined = session.relation.parentSessionId;
    let currentChildPath: string | undefined = session.path;
    const visited = new Set<string>([session.id]);
    let depth = 0;
    let lastCwd: string | undefined;

    while (currentId && depth < 32) {
      if (visited.has(currentId)) return undefined;
      visited.add(currentId);
      depth += 1;

      const inList = byId.get(currentId);
      if (inList) {
        if (inList.cwd) lastCwd = inList.cwd;
        if (!isHiddenRelation(inList.relation)) return inList.cwd || lastCwd;
        currentChildPath = inList.path;
        currentId = inList.relation.parentSessionId;
        continue;
      }

      const external = await lookupExternalParent(currentId, currentChildPath);
      if (!external) return lastCwd;
      if (external.cwd) lastCwd = external.cwd;
      if (!external.parentId) return external.cwd || lastCwd;
      currentChildPath = external.path;
      currentId = external.parentId;
    }
    return lastCwd;
  };

  const ancestorCwdEntries = await Promise.all(
    targetSessions
      .filter((session) => isHiddenRelation(session.relation))
      .map(async (session) => [session.id, await resolveHiddenAncestorCwd(session)] as const),
  );
  const ancestorCwdBySessionId = new Map<string, string>();
  for (const [id, cwd] of ancestorCwdEntries) {
    if (cwd) ancestorCwdBySessionId.set(id, cwd);
  }

  const uniqueCwds = [...new Set([
    ...targetSessions.map((session) => session.cwd).filter(Boolean),
    ...ancestorCwdBySessionId.values(),
  ])];
  const projectEntries = await Promise.all(uniqueCwds.map(async (cwd) => {
    return [cwd, await resolveProject(cwd)] as const;
  }));
  const projectByCwd = new Map<string, ProjectInfo>(projectEntries);

  return sessions.map((session) => {
    const isTarget = !projectSessionIds || projectSessionIds.has(session.id);
    const ownProject = isTarget && session.cwd ? projectByCwd.get(session.cwd) : undefined;
    const ancestorCwd = isTarget ? ancestorCwdBySessionId.get(session.id) : undefined;
    const ancestorProject = ancestorCwd ? projectByCwd.get(ancestorCwd) : undefined;
    if (ancestorCwd) {
      const projectRoot = ancestorProject?.projectRoot ?? ancestorCwd;
      const projectKey = projectIdentityKey(projectRoot);
      const sameProjectAsAncestor = Boolean(ownProject && projectIdentityKey(ownProject.projectRoot) === projectKey);
      return {
        ...session,
        projectRoot,
        projectKey,
        ...projectMetadataFields(sameProjectAsAncestor ? ownProject : ancestorProject),
      };
    }

    const projectRoot = ownProject?.projectRoot ?? session.cwd;
    return {
      ...session,
      projectRoot,
      projectKey: projectIdentityKey(projectRoot),
      ...projectMetadataFields(ownProject),
    };
  });
}

interface FirstMessageDisplayCacheEntry {
  mtimeMs: number;
  size: number;
  message: string;
  explicit?: boolean;
  contextSourceSessionId?: string;
}

interface SessionListDisplayInfo {
  message: string;
  contextSourceSessionId?: string;
}

const FIRST_MESSAGE_CACHE_MAX_ENTRIES = 4_000;

function getFirstMessageCache(): Map<string, FirstMessageDisplayCacheEntry> {
  if (!globalThis.__piFirstMessageCache) globalThis.__piFirstMessageCache = new Map();
  return globalThis.__piFirstMessageCache;
}

function extractUserMessageText(content: unknown): string | undefined {
  const raw = typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
        .filter((block): block is { type?: unknown; text?: unknown } => Boolean(block) && typeof block === "object"
          && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string")
        .map((block) => block.text as string)
        .join(" ")
      : "";
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function extractFirstMessageDisplayFast(filePath: string, fallback: string): SessionListDisplayInfo & { explicit: boolean } {
  let fd: number | undefined;
  let contextSourceSessionId: string | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(65536);
    const bytesRead = readSync(fd, buf, 0, 65536, 0);
    closeSync(fd);
    fd = undefined;

    const text = buf.toString("utf8", 0, bytesRead);
    const lines = text.split("\n");
    let seenFirstUser = false;
    let firstUserMsgId: string | undefined;
    let firstUserText: string | undefined;
    let firstSessionControlMessage: string | undefined;
    const displayInputs = new Map<string, string>();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      if (entry.type === "session") {
        const sourceId = typeof entry.contextSourceSessionId === "string" ? entry.contextSourceSessionId.trim() : "";
        if (sourceId) contextSourceSessionId = sourceId;
      } else if (!firstSessionControlMessage) {
        firstSessionControlMessage = sessionControlDisplayText(entry);
        if (firstSessionControlMessage) {
          // Keep scanning: a real user message remains the canonical title.
          continue;
        }
      }
      if (entry.type === "message") {
        const msg = entry.message as Record<string, unknown> | undefined;
        if (msg?.role === "user" && !seenFirstUser) {
          seenFirstUser = true;
          firstUserMsgId = typeof entry.id === "string" ? entry.id : undefined;
          firstUserText = extractUserMessageText(msg.content);
          if (firstUserMsgId && displayInputs.has(firstUserMsgId)) {
            return {
              message: displayInputs.get(firstUserMsgId)!,
              explicit: true,
              ...(contextSourceSessionId ? { contextSourceSessionId } : {}),
            };
          }
        } else if (seenFirstUser && (msg?.role === "assistant" || msg?.role === "toolResult")) {
          break;
        }
      } else if (entry.type === "custom" && entry.customType === SESSION_DISPLAY_INPUT_CUSTOM_TYPE) {
        const data = entry.data as Record<string, unknown> | undefined;
        const targetEntryId = typeof data?.targetEntryId === "string" ? data.targetEntryId.trim() : undefined;
        const input = typeof data?.input === "string" ? data.input.trim() : undefined;
        if (targetEntryId && input) {
          displayInputs.set(targetEntryId, input);
          if (firstUserMsgId && targetEntryId === firstUserMsgId) {
            return {
              message: input,
              explicit: true,
              ...(contextSourceSessionId ? { contextSourceSessionId } : {}),
            };
          }
        }
      }

      if (i > 100) break;
    }

    if (firstUserMsgId && displayInputs.has(firstUserMsgId)) {
      return {
        message: displayInputs.get(firstUserMsgId)!,
        explicit: true,
        ...(contextSourceSessionId ? { contextSourceSessionId } : {}),
      };
    }
    if (firstUserText && (!fallback || fallback === "(no messages)")) {
      return {
        message: firstUserText,
        explicit: true,
        ...(contextSourceSessionId ? { contextSourceSessionId } : {}),
      };
    }
    if (!seenFirstUser && firstSessionControlMessage) {
      return {
        message: firstSessionControlMessage,
        explicit: true,
        ...(contextSourceSessionId ? { contextSourceSessionId } : {}),
      };
    }
  } catch {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  return { message: fallback, explicit: false, ...(contextSourceSessionId ? { contextSourceSessionId } : {}) };
}

function sessionListDisplayInfo(filePath: string, fallback: string): SessionListDisplayInfo {
  try {
    if (!existsSync(filePath)) return { message: fallback };
    const fileStat = statSync(filePath);
    const cache = getFirstMessageCache();
    const cached = cache.get(filePath);
    if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size
      && (cached.explicit || !fallback || fallback === "(no messages)")) {
      return {
        message: cached.message,
        ...(cached.contextSourceSessionId ? { contextSourceSessionId: cached.contextSourceSessionId } : {}),
      };
    }

    const info = extractFirstMessageDisplayFast(filePath, fallback);
    cache.delete(filePath);
    cache.set(filePath, {
      mtimeMs: fileStat.mtimeMs,
      size: fileStat.size,
      message: info.message,
      explicit: info.explicit,
      ...(info.contextSourceSessionId ? { contextSourceSessionId: info.contextSourceSessionId } : {}),
    });
    trimMap(cache, FIRST_MESSAGE_CACHE_MAX_ENTRIES);
    return {
      message: info.message,
      ...(info.contextSourceSessionId ? { contextSourceSessionId: info.contextSourceSessionId } : {}),
    };
  } catch {
    return { message: fallback };
  }
}

function isCurrentPersistedSession(session: SessionInfo, includeArchived: boolean): boolean {
  const scope = session.path ? sessionPathScope(session.path) : undefined;
  // Keep this helper usable with synthetic paths in pure merge callers; real
  // Reader listings always live under one of the two session roots.
  if (!scope) return Boolean(session.path);
  if (!existsSync(session.path)) return false;
  return scope === "active" || (includeArchived && scope === "archived");
}

function filterCurrentPersistedSessions(sessions: SessionInfo[], includeArchived: boolean): SessionInfo[] {
  return sessions.filter((session) => isCurrentPersistedSession(session, includeArchived));
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
  options: { includeArchived?: boolean } = {},
): SessionInfo[] {
  const includeArchived = options.includeArchived === true;
  const currentPersistedSessions = filterCurrentPersistedSessions(persistedSessions, includeArchived);
  const archivedSessionsDir = resolvePath(getPiSessionRoots().archivedSessionsDir);
  const currentRuntimeSessions = supplementalSessions.filter((session) => {
    const archivedPath = session.path
      ? resolvePathWithinDefaultSessions(session.path, archivedSessionsDir)
      : null;
    if (archivedPath) {
      return includeArchived && (session.transient === true || existsSync(session.path));
    }
    // A runtime snapshot may outlive its JSONL move/delete. Keep only real
    // files, except explicitly transient sessions that have not been flushed.
    return session.transient === true || Boolean(session.path && existsSync(session.path));
  });
  const byId = new Map(currentRuntimeSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  for (const session of currentPersistedSessions) byId.set(session.id, session);
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

async function loadAllSessionsFromSdk(projectSessionIds?: ReadonlySet<string>): Promise<SessionInfo[]> {
  const piSessions: PiSessionInfo[] = await SessionManager.listAll();
  const pathToId = new Map<string, string>();
  for (const s of piSessions) pathToId.set(sessionPathKey(s.path), s.id);
  const parentLookupCache = new Map<string, string | null>();

  const sessions = piSessions
    .map((s) => {
    cacheSessionPath(s.id, s.path);
    const displayInfo = sessionListDisplayInfo(s.path, s.firstMessage || "(no messages)");
    const effectiveParentPath = resolveEffectiveParentSessionPath(s.path, s.parentSessionPath);
    const parentSessionId = effectiveParentPath
      ? resolveParentSessionIdReadOnly(effectiveParentPath, pathToId, parentLookupCache)
      : undefined;
    const relation = relationForListedSession(s.path, s.id, parentSessionId, effectiveParentPath, displayInfo.message);
    return {
      path: s.path,
      id: s.id,
      cwd: s.cwd,
      name: s.name,
      created: safeIsoDate(s.created),
      modified: safeIsoDate(s.modified),
      messageCount: s.messageCount,
      firstMessage: displayInfo.message,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(relation ? { relation } : {}),
      ...(displayInfo.contextSourceSessionId ? { contextSourceSessionId: displayInfo.contextSourceSessionId } : {}),
      transient: false,
    };
  });
  return filterCurrentPersistedSessions(await attachSessionProjectInfo(sessions, projectSessionIds), false);
}

export function sessionDirectoryForCwd(cwd: string): string {
  const safePath = `--${resolvePath(cwd).replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(getPiSessionRoots().sessionsDir, safePath);
}

function relationForListedSession(
  filePath: string,
  sessionId: string,
  parentSessionId?: string,
  parentSessionPath?: string,
  firstMessage?: string,
): SessionInfo["relation"] | undefined {
  try {
    const entries = readSessionRelationEntries(filePath);
    const subagent = readSubagentRun(entries, sessionId, filePath);
    if (subagent) {
      return {
        kind: "subagent",
        parentSessionId: subagent.parentSessionId,
        profile: subagent.profile,
        description: subagent.description,
        ...(subagent.model ? { model: subagent.model } : {}),
        status: subagent.status,
      };
    }
    const piSubagent = piSubagentRelation(filePath, firstMessage, parentSessionPath, parentSessionId);
    if (piSubagent) return piSubagent;
    const side = readSideRelation(entries);
    if (side) return { kind: "side", ...side };
    return forkRelation(parentSessionPath, parentSessionId);
  } catch {
    return piSubagentRelation(filePath, firstMessage, parentSessionPath, parentSessionId)
      ?? forkRelation(parentSessionPath, parentSessionId);
  }
}

export async function listProjectSessions(
  projectRoot: string,
  supplementalSessions: SessionInfo[] = [],
): Promise<SessionInfo[]> {
  const requestedRoot = projectRoot.trim();
  if (!requestedRoot || !isAbsolute(requestedRoot)) throw new Error("projectRoot must be an absolute path");

  const project = await resolveProject(requestedRoot);
  const projectCwds: string[] = [];
  const physicalPath = (cwd: string): string => {
    try { return process.platform === "win32" || process.platform === "darwin" ? realpathSync.native(cwd) : realpathSync(cwd); }
    catch { return cwd; }
  };
  const addProjectCwd = (cwd: string) => {
    const physical = physicalPath(cwd);
    if (!projectCwds.some((existing) => samePath(physicalPath(existing), physical))) projectCwds.push(physical);
  };
  addProjectCwd(requestedRoot);
  addProjectCwd(project.projectRoot);
  if (project.isTopLevel) {
    try {
      for (const worktree of await listWorktrees(project.projectRoot)) {
        addProjectCwd(worktree.path);
      }
    } catch {
      // Non-Git workspaces (or unavailable Git) still use the primary session directory.
    }
  }

  const piSessions = (await Promise.all(
    projectCwds.map((cwd) => SessionManager.list(cwd, sessionDirectoryForCwd(cwd))),
  )).flat();
  const pathToId = new Map(piSessions.map((session) => [sessionPathKey(session.path), session.id]));
  const parentLookupCache = new Map<string, string | null>();
  const sessions = piSessions
    .map((session) => {
      cacheSessionPath(session.id, session.path);
      const displayInfo = sessionListDisplayInfo(session.path, session.firstMessage || "(no messages)");
      const effectiveParentPath = resolveEffectiveParentSessionPath(session.path, session.parentSessionPath);
      const parentSessionId = effectiveParentPath
        ? resolveParentSessionIdReadOnly(effectiveParentPath, pathToId, parentLookupCache)
        : undefined;
      const relation = relationForListedSession(session.path, session.id, parentSessionId, effectiveParentPath, displayInfo.message);
      return {
        path: session.path,
        id: session.id,
        cwd: session.cwd,
        name: session.name,
        created: safeIsoDate(session.created),
        modified: safeIsoDate(session.modified),
        messageCount: session.messageCount,
        firstMessage: displayInfo.message,
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(relation ? { relation } : {}),
        ...(displayInfo.contextSourceSessionId ? { contextSourceSessionId: displayInfo.contextSourceSessionId } : {}),
        transient: false,
      };
    });
  const attachedSessions = await attachSessionProjectInfo(sessions);
  const persistedSessions = filterCurrentPersistedSessions(attachedSessions, false)
    .filter((session) => samePath(session.projectRoot ?? "", project.projectRoot));
  const candidateRuntimeSessions = supplementalSessions.filter((session) =>
    isHiddenRelation(session.relation)
    || Boolean(session.cwd && projectCwds.some((cwd) => samePath(cwd, physicalPath(session.cwd)))));
  const runtimeSessions = (await attachSessionProjectInfo(candidateRuntimeSessions))
    .filter((session) => samePath(session.projectRoot ?? "", project.projectRoot));
  return mergeSessionLists(persistedSessions, runtimeSessions);
}

type ScannedSubagent = NonNullable<ReturnType<typeof readSubagentRun>>;

const PI_SUBAGENT_TAIL_PROBE_MAX_BYTES = 64 * 1024;

export function inferPiSubagentStatusFromEntries(entries: readonly SessionEntry[]): SubagentSessionStatus {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (entry.message.stopReason === "aborted") return "aborted";
    if (entry.message.stopReason === "error") return "failed";
    if (entry.message.stopReason === "toolUse") return "running";
    return "completed";
  }
  return "starting";
}

function inferPiSubagentStatus(filePath: string): SubagentSessionStatus {
  let lines: string[];
  try { lines = readBoundedTailLines(filePath, PI_SUBAGENT_TAIL_PROBE_MAX_BYTES); }
  catch { return "interrupted"; }
  return inferPiSubagentStatusFromEntries(parseSessionEntries(lines));
}

function inferParentSessionIdFromPath(parentSessionPath: string): string {
  const base = basename(parentSessionPath, ".jsonl");
  const underscore = base.lastIndexOf("_");
  return underscore >= 0 && underscore + 1 < base.length ? base.slice(underscore + 1) : base;
}

export function detectPiSubagentRelation(
  childPath: string,
  firstMessage: string | undefined,
  parentSessionPath: string | undefined,
  parentSessionId: string | undefined,
  entries?: readonly SessionEntry[],
): SessionInfo["relation"] | undefined {
  if (!parentSessionPath || !matchesPiSubagentSessionPath(parentSessionPath, childPath, getPiSessionRoots())) return undefined;
  return {
    kind: "subagent",
    parentSessionId: parentSessionId || inferParentSessionIdFromPath(parentSessionPath),
    profile: "pi-subagents",
    description: firstMessage || "Subagent",
    status: entries ? inferPiSubagentStatusFromEntries(entries) : inferPiSubagentStatus(childPath),
  };
}

function piSubagentRelation(
  childPath: string,
  firstMessage: string | undefined,
  parentSessionPath: string | undefined,
  parentSessionId: string | undefined,
): SessionInfo["relation"] | undefined {
  return detectPiSubagentRelation(childPath, firstMessage, parentSessionPath, parentSessionId);
}

export function buildScannedSessionList(scanned: ScannedSessionInfo[], archived = false, projectSessionIds?: ReadonlySet<string>, identityRead?: SessionIdentityRead): Promise<SessionInfo[]> {
  const pathToId = new Map<string, string>();
  for (const session of scanned) pathToId.set(sessionPathKey(session.path), session.id);
  const parentLookupCache = new Map<string, string | null>();
  const sessions = scanned
    .map((item) => {
    cacheSessionPath(item.id, item.path);
    const effectiveParentPath = resolveEffectiveParentSessionPath(item.path, item.parentSessionPath);
    const parentSessionId = effectiveParentPath
      ? resolveParentSessionIdReadOnly(effectiveParentPath, pathToId, parentLookupCache)
      : undefined;
    let subagent: ScannedSubagent | null = null;
    let side: { parentSessionId: string } | null = null;
    if (effectiveParentPath) {
      try {
        const relationEntries = readSessionRelationEntries(item.path);
        subagent = readSubagentRun(relationEntries, item.id, item.path);
        side = subagent ? null : readSideRelation(relationEntries);
      } catch { /* Concurrent removal or malformed session. */ }
    }
    const piSubagent = subagent ? undefined : piSubagentRelation(item.path, item.firstMessage, effectiveParentPath, parentSessionId);
    return {
      path: item.path,
      id: item.id,
      cwd: item.cwd,
      name: item.name,
      created: item.created.toISOString(),
      modified: item.modified.toISOString(),
      messageCount: item.messageCount,
      firstMessage: item.detailsPending && !item.firstMessage ? "" : item.firstMessage || "(no messages)",
      parentSessionId,
      ...(item.contextSourceSessionId ? { contextSourceSessionId: item.contextSourceSessionId } : {}),
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, ...(subagent.model ? { model: subagent.model } : {}), status: subagent.status } }
        : piSubagent
          ? { relation: piSubagent }
          : side
            ? { relation: { kind: "side" as const, ...side } }
            : item.parentSessionPath
              ? { relation: forkRelation(item.parentSessionPath, parentSessionId) }
              : {}),
      transient: false,
      ...(archived ? { archived: true as const } : {}),
      ...(item.detailsPending ? { detailsPending: true } : {}),
    };
  });
  return attachSessionProjectInfo(sessions, projectSessionIds, identityRead);
}

async function loadAllSessions(projectSessionIds?: ReadonlySet<string>): Promise<SessionInfo[]> {
  // When tests monkey-patch SessionManager.listAll, respect the test harness.
  if (SessionManager.listAll !== (globalThis as Record<string, unknown>).__piOriginalSessionManagerListAll && typeof SessionManager.listAll === "function") {
    return loadAllSessionsFromSdk(projectSessionIds);
  }
  try {
    return filterCurrentPersistedSessions(await buildScannedSessionList(await listSessionsIncremental(), false, projectSessionIds), false);
  } catch (error) {
    return loadAllSessionsFromSdk(projectSessionIds);
  }
}

export async function readSessionSummaries(options: { readOnly?: boolean } = {}) {
  const scan = await readSessionScan({ deferDetails: true, ...options });
  const sessions = filterCurrentPersistedSessions(await buildScannedSessionList(scan.rows), false);
  return { sessions, complete: scan.complete && await scan.isCurrent(), isCurrent: scan.isCurrent };
}

export async function listSessionSummaries(options: { readOnly?: boolean; requireComplete?: boolean } = {}): Promise<SessionInfo[]> {
  if (!options.requireComplete) {
    return filterCurrentPersistedSessions(await buildScannedSessionList(await listSessionsIncremental({ deferDetails: true, readOnly: options.readOnly })), false);
  }
  const { sessions, complete } = await readSessionSummaries(options);
  if (!complete) throw new SessionInventoryError("unavailable");
  return sessions;
}

interface ArchivedDirCacheEntry {
  mtimeMs: number;
  sessions: PiSessionInfo[];
}

const ARCHIVED_DIR_CACHE_MAX_ENTRIES = 64;
const ARCHIVED_DIR_CACHE_MAX_SESSIONS = 2_000;

function getArchivedDirCache(): Map<string, ArchivedDirCacheEntry> {
  if (!globalThis.__piArchivedDirCache) globalThis.__piArchivedDirCache = new Map();
  return globalThis.__piArchivedDirCache;
}

async function loadArchivedSessions(projectSessionIds?: ReadonlySet<string>): Promise<SessionInfo[]> {
  const { archivedSessionsDir } = getPiSessionRoots();
  if (!existsSync(archivedSessionsDir)) return [];

  // Keep the SDK path for isolated tests that monkey-patch listAll, and as a
  // compatibility fallback if the incremental archive scan encounters a
  // malformed/racing tree. The normal path shares the canonical scanner with
  // active sessions instead of importing the retired summary-index design.
  if (SessionManager.listAll !== (globalThis as Record<string, unknown>).__piOriginalSessionManagerListAll) {
    return loadArchivedSessionsFromSdk(projectSessionIds);
  }
  try {
    const sessions = await buildScannedSessionList(
      await listSessionsIncremental({ sessionsDir: archivedSessionsDir }),
      true,
      projectSessionIds,
    );
    return filterCurrentPersistedSessions(sessions, true);
  } catch {
    return loadArchivedSessionsFromSdk(projectSessionIds);
  }
}

async function loadArchivedSessionsFromSdk(projectSessionIds?: ReadonlySet<string>): Promise<SessionInfo[]> {
  const generation = globalThis.__piSessionListGeneration ?? 0;
  const { archivedSessionsDir } = getPiSessionRoots();
  if (!existsSync(archivedSessionsDir)) return [];

  let projectDirs: string[] = [];
  try {
    projectDirs = readdirSync(archivedSessionsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(archivedSessionsDir, e.name));
  } catch {
    return [];
  }

  const dirCache = getArchivedDirCache();
  const dirResults = await Promise.all(projectDirs.map(async (dir) => {
    try {
      const dirMtimeMs = statSync(dir).mtimeMs;
      const cached = dirCache.get(dir);
      if (
        cached
        && cached.mtimeMs === dirMtimeMs
        && cached.sessions.length <= ARCHIVED_DIR_CACHE_MAX_SESSIONS
      ) {
        dirCache.delete(dir);
        dirCache.set(dir, cached);
        return cached.sessions;
      }
      const listed = await SessionManager.listAll(dir);
      if (
        listed.length <= ARCHIVED_DIR_CACHE_MAX_SESSIONS
        && (globalThis.__piSessionListGeneration ?? 0) === generation
      ) {
        dirCache.delete(dir);
        dirCache.set(dir, { mtimeMs: dirMtimeMs, sessions: listed });
        while (dirCache.size > ARCHIVED_DIR_CACHE_MAX_ENTRIES) {
          const oldest = dirCache.keys().next().value;
          if (oldest === undefined) break;
          dirCache.delete(oldest);
        }
      } else {
        dirCache.delete(dir);
      }
      return listed;
    } catch {
      return [];
    }
  }));
  const piSessions: PiSessionInfo[] = dirResults.flat();

  const pathToId = new Map<string, string>();
  for (const s of piSessions) pathToId.set(sessionPathKey(s.path), s.id);
  const parentLookupCache = new Map<string, string | null>();

  const sessions = piSessions
    .map((s) => {
    // Mirror loadAllSessions: populate the id→path cache so resolveSessionPath
    // can find archived sessions (view/rename/delete/unarchive all rely on it).
    cacheSessionPath(s.id, s.path);
    const displayInfo = sessionListDisplayInfo(s.path, s.firstMessage || "(no messages)");
    const effectiveParentPath = resolveEffectiveParentSessionPath(s.path, s.parentSessionPath);
    const parentSessionId = effectiveParentPath
      ? resolveParentSessionIdReadOnly(effectiveParentPath, pathToId, parentLookupCache)
      : undefined;
    const relation = relationForListedSession(s.path, s.id, parentSessionId, effectiveParentPath, displayInfo.message);
    return {
      path: s.path,
      id: s.id,
      cwd: s.cwd,
      name: s.name,
      created: safeIsoDate(s.created),
      modified: safeIsoDate(s.modified),
      messageCount: s.messageCount,
      firstMessage: displayInfo.message,
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(relation ? { relation } : {}),
      ...(displayInfo.contextSourceSessionId ? { contextSourceSessionId: displayInfo.contextSourceSessionId } : {}),
      transient: false,
      archived: true as const,
    };
  });
  return filterCurrentPersistedSessions(await attachSessionProjectInfo(sessions, projectSessionIds), true);
}

type SessionListOptions = { force?: boolean; readOnly?: boolean; projectSessionIds?: ReadonlySet<string> };

export class SessionInventoryError extends Error {
  readonly code: "session_inventory_changed" | "session_inventory_unavailable";

  constructor(reason: "changed" | "unavailable") {
    super(reason === "changed" ? "Session inventory changed while loading" : "Session inventory is incomplete");
    this.code = reason === "changed" ? "session_inventory_changed" : "session_inventory_unavailable";
  }
}

export async function readSessionCatalogRows(archived: boolean, options: SessionListOptions, identityRead?: SessionIdentityRead) {
  const version = getSessionInventoryVersion();
  const sessionsDir = archived ? getPiSessionRoots().archivedSessionsDir : undefined;
  // Catalog reads can share one scan even when they enrich different projects.
  const scan = await readSessionScan({ sessionsDir, readOnly: options.readOnly });
  if (!scan.complete) throw new SessionInventoryError("unavailable");
  const ids = new Set<string>();
  for (const { id } of scan.rows) {
    if (ids.has(id)) throw new SessionPathConflictError(id);
    ids.add(id);
  }
  const sessions = await buildScannedSessionList(scan.rows, archived, options.projectSessionIds, identityRead);
  return {
    sessions,
    activity: scan.activity,
    worktreeAssociations: scan.worktreeAssociations,
    hasHeaderlessMetadata: scan.hasHeaderlessMetadata,
    async verify() {
      const current = await scan.isCurrent();
      if (!current || getSessionInventoryVersion() !== version) throw new SessionInventoryError("changed");
    },
  };
}

function readSessionInventory(archived: boolean, options: SessionListOptions, inventoryVersion: number): Promise<SessionInfo[]> {
  if (options.readOnly) {
    const sessionsDir = archived ? getPiSessionRoots().archivedSessionsDir : undefined;
    return listSessionsIncremental({ sessionsDir, readOnly: true })
      .then(scanned => buildScannedSessionList(scanned, archived, options.projectSessionIds));
  }
  const cacheKey = archived ? "__piArchivedListCache" : "__piSessionListCache";
  const promiseKey = archived ? "__piArchivedListPromise" : "__piSessionListPromise";
  const versionKey = archived ? "__piArchivedListPromiseGeneration" : "__piSessionListPromiseGeneration";
  const cached = globalThis[cacheKey];
  if (!options.force && cached && Date.now() - cached.ts < SESSION_LIST_CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }
  const load = archived ? loadArchivedSessions : loadAllSessions;
  // A scoped projection does not wait for projects outside its scope.
  if (options.projectSessionIds) return load(options.projectSessionIds);
  const pending = globalThis[promiseKey];
  if (pending && globalThis[versionKey] === inventoryVersion) return pending;

  const contentVersion = () => archived ? globalThis.__piArchivedContentVersion ?? 0 : getSessionListVersion();
  const startVersion = contentVersion();
  const scan = load().then(data => {
    if (contentVersion() === startVersion && getSessionInventoryVersion() === inventoryVersion) {
      globalThis[cacheKey] = { data, ts: Date.now() };
    }
    return data;
  }).finally(() => {
    if (globalThis[promiseKey] === scan) {
      globalThis[promiseKey] = undefined;
      globalThis[versionKey] = undefined;
    }
  });
  globalThis[promiseKey] = scan;
  globalThis[versionKey] = inventoryVersion;
  return scan;
}

async function listSessionInventory(archived: boolean, options: SessionListOptions): Promise<SessionInfo[]> {
  if (!options.readOnly) pruneOrphanedSubprojectAssignments();
  const version = getSessionInventoryVersion();
  const data = await readSessionInventory(archived, options, version);
  if (version !== getSessionInventoryVersion()) throw new SessionInventoryError("changed");
  return filterCurrentPersistedSessions(data, archived).filter(session => Boolean(session.archived) === archived);
}

export function listAllSessions(options: SessionListOptions = {}): Promise<SessionInfo[]> {
  return listSessionInventory(false, options);
}

export function listArchivedSessions(options: SessionListOptions = {}): Promise<SessionInfo[]> {
  return listSessionInventory(true, options);
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathStateCache: Map<string, Partial<Record<"active" | "archived", string>>> | undefined;
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionInventoryVersion: number | undefined;
  var __piArchivedContentVersion: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number } | undefined;
  var __piArchivedListCache: { data: SessionInfo[]; ts: number } | undefined;
  var __piArchivedListPromise: Promise<SessionInfo[]> | undefined;
  var __piArchivedListPromiseGeneration: number | undefined;
  var __piArchivedDirCache: Map<string, ArchivedDirCacheEntry> | undefined;
  var __piFirstMessageCache: Map<string, FirstMessageDisplayCacheEntry> | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;
const SESSION_PATH_CACHE_MAX_ENTRIES = 2_000;
const PATH_STATE_CACHE_MAX_ENTRIES = 2_000;
const PATH_TO_ID_CACHE_MAX_ENTRIES = 4_000;

function trimMap<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function invalidateSessionListCache({ contentOnly = false, archived = false } = {}): void {
  globalThis.__piSessionListGeneration = getSessionListVersion() + 1;
  if (!contentOnly || !archived) globalThis.__piSessionListCache = undefined;
  if (!contentOnly || archived) {
    globalThis.__piArchivedContentVersion = (globalThis.__piArchivedContentVersion ?? 0) + 1;
    globalThis.__piArchivedListCache = undefined;
    globalThis.__piArchivedDirCache?.clear();
  }
  if (!contentOnly) {
    globalThis.__piSessionInventoryVersion = getSessionInventoryVersion() + 1;
    globalThis.__piFirstMessageCache?.clear();
  }
}

export function getSessionListVersion(): number {
  return globalThis.__piSessionListGeneration ?? 0;
}

export function getSessionInventoryVersion(): number {
  return globalThis.__piSessionInventoryVersion ?? 0;
}

/** Publish only after the complete bundle's target identities and source absence have been verified. */
export function publishSessionBundleMove(members: readonly { id: string; oldPath: string; path: string }[]): void {
  for (const { id, oldPath, path } of members) {
    invalidateSessionReadCache(oldPath);
    invalidateSessionReadCache(path);
    invalidateSessionPathCache(id);
    cacheSessionPath(id, path);
  }
  if (members.length) invalidateSessionListCache();
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  trimMap(globalThis.__piSessionPathCache, SESSION_PATH_CACHE_MAX_ENTRIES);
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  trimMap(globalThis.__piPathToSessionIdCache, PATH_TO_ID_CACHE_MAX_ENTRIES);
  return globalThis.__piPathToSessionIdCache;
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
type SessionPathScope = "active" | "archived";

export interface ResolveSessionPathOptions {
  /** Resolve only from this storage root; required by stateful mutations. */
  archived?: boolean;
}

export class SessionPathConflictError extends Error {
  readonly code = "session_path_conflict";

  constructor(sessionId: string) {
    super(`Session ${sessionId} has more than one persisted path`);
    this.name = "SessionPathConflictError";
  }
}

export class SessionPathSelectionError extends Error {
  readonly code = "session_path_selection_changed";

  constructor(sessionId: string) {
    super(`Selected path no longer identifies session ${sessionId}`);
    this.name = "SessionPathSelectionError";
  }
}

function defaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function resolvePathWithinDefaultSessions(
  filePath: string,
  sessionsDir = resolvePath(defaultSessionsDir()),
): string | null {
  const candidatePath = resolvePath(filePath);
  const relativePath = relative(sessionPathKey(sessionsDir), sessionPathKey(candidatePath));
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
    ? candidatePath
    : null;
}

function sessionPathScope(filePath: string): SessionPathScope | undefined {
  const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
  if (resolvePathWithinDefaultSessions(filePath, resolvePath(archivedSessionsDir))) return "archived";
  if (resolvePathWithinDefaultSessions(filePath, resolvePath(sessionsDir))) return "active";
  return undefined;
}

function getPathStateCache(): Map<string, Partial<Record<SessionPathScope, string>>> {
  if (!globalThis.__piSessionPathStateCache) globalThis.__piSessionPathStateCache = new Map();
  trimMap(globalThis.__piSessionPathStateCache, PATH_STATE_CACHE_MAX_ENTRIES);
  return globalThis.__piSessionPathStateCache;
}

function currentCachedPath(
  path: string | undefined,
  expectedScope: SessionPathScope | undefined,
  expectedSessionId: string,
): string | undefined {
  if (!path) return undefined;
  const scope = sessionPathScope(path);
  if (expectedScope && scope !== expectedScope) return undefined;
  // A late list scan must not resurrect a path after archive/delete moved it.
  if (scope && !existsSync(path)) return undefined;
  // Runtime-owned paths outside Reader's storage roots are not eligible for
  // active/archive duplicate resolution; preserve the SDK's pre-flush path
  // cache even when its custom file has not exposed a readable header yet.
  if (!scope) return path;
  // A path cache is only an index. Re-read the header before trusting it so a
  // replaced file cannot inherit another session's cached identity.
  try {
    return readSessionHeader(path)?.id === expectedSessionId ? path : undefined;
  } catch {
    return undefined;
  }
}

function getCachedSessionPath(sessionId: string, archived?: boolean): string | undefined {
  const scoped = getPathStateCache().get(sessionId);
  const activePath = currentCachedPath(scoped?.active, "active", sessionId);
  const archivedPath = currentCachedPath(scoped?.archived, "archived", sessionId);
  if (archived === undefined && activePath && archivedPath) {
    throw new SessionPathConflictError(sessionId);
  }
  const scope: SessionPathScope | undefined = archived === undefined ? undefined : archived ? "archived" : "active";
  if (scope === "active" && activePath) return activePath;
  if (scope === "archived" && archivedPath) return archivedPath;
  if (archived === undefined && activePath) return activePath;
  if (archived === undefined && archivedPath) return archivedPath;

  return currentCachedPath(getPathCache().get(sessionId), scope, sessionId);
}

async function collectSessionIdentities(archived: boolean, requireComplete: boolean) {
  const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
  const scan = await readSessionScan({ sessionsDir: archived ? archivedSessionsDir : sessionsDir, readOnly: true, deferDetails: true });
  if (requireComplete && !scan.identityComplete) throw new SessionInventoryError("unavailable");
  const byId = new Map<string, ScannedSessionIdentity | null>();
  for (const row of scan.identities.values()) byId.set(row.id, byId.has(row.id) ? null : row);
  return {
    hasHeaderlessMetadata: scan.hasHeaderlessMetadata,
    find(id: string) {
      const row = byId.get(id);
      if (row === null) throw new SessionPathConflictError(id);
      return row;
    },
    isCurrent: scan.isCurrent,
  };
}

export async function readSessionIdentityLookup(archived: boolean, requireComplete = true) {
  const version = getSessionInventoryVersion();
  const lookup = await collectSessionIdentities(archived, requireComplete);
  if (!await lookup.isCurrent() || getSessionInventoryVersion() !== version) throw new SessionInventoryError("changed");
  return lookup;
}

type SessionIdentityRead = ReturnType<typeof createSessionIdentityRead>;

function sameParentFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/** One activity response attempt: share the inventory, but verify after both roots and all enrichment have settled. */
export function createSessionIdentityRead() {
  type Lookup = Awaited<ReturnType<typeof collectSessionIdentities>>;
  const version = getSessionInventoryVersion();
  let active: Promise<Lookup> | undefined;
  let archived: Promise<Lookup> | undefined;
  const used = new Set<Lookup>();
  const parents = new Map<string, { id: string; stat: BigIntStats; info: ExternalParentInfo }>();
  let parentChanged = false;
  return {
    async readArchived() {
      const lookup = await (archived ??= collectSessionIdentities(true, true));
      used.add(lookup);
      return lookup;
    },
    async resolvePath(id: string) {
      if (!SESSION_ID_PATTERN.test(id)) return null;
      const [a, b] = await Promise.all([active ??= collectSessionIdentities(false, true), archived ??= collectSessionIdentities(true, true)]);
      used.add(a);
      used.add(b);
      const foundActive = a.find(id), foundArchived = b.find(id);
      if (foundActive && foundArchived) throw new SessionPathConflictError(id);
      return foundActive?.path ?? foundArchived?.path ?? null;
    },
    readParent(path: string, id: string): ExternalParentInfo | null {
      const seen = parents.get(path);
      if (seen?.id === id) return seen.info;
      try {
        const stat = statSync(path, { bigint: true });
        const info = !seen && stat.isFile() ? readExternalParentInfo(path, id) : null;
        if (info && sameParentFile(stat, statSync(path, { bigint: true }))) {
          parents.set(path, { id, stat, info });
          return info;
        }
      } catch { /* The path was already resolved; failure here means the view may have changed. */ }
      parentChanged = true;
      return null;
    },
    async verify(verifyCatalog: () => Promise<void>) {
      if (parentChanged) throw new SessionInventoryError("changed");
      if (used.size === 0 && parents.size === 0) return verifyCatalog();
      const [current] = await Promise.all([Promise.all([...used].map(lookup => lookup.isCurrent())), verifyCatalog()]);
      if (!current.every(Boolean) || getSessionInventoryVersion() !== version) throw new SessionInventoryError("changed");
      for (const [path, { id, stat: before, info }] of parents) {
        try {
          const stat = statSync(path, { bigint: true });
          if (stat.isFile() && stat.dev === before.dev && stat.ino === before.ino) {
            if (sameParentFile(stat, before)) continue;
            // A normal message append need not invalidate an unchanged project lineage.
            const fresh = readExternalParentInfo(path, id);
            if (fresh && fresh.cwd === info.cwd && fresh.parentId === info.parentId && sameParentFile(stat, statSync(path, { bigint: true }))) continue;
          }
        } catch { /* Missing or unreadable parents invalidate the response. */ }
        throw new SessionInventoryError("changed");
      }
    },
  };
}

function counterpartSessionPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const scope = sessionPathScope(filePath);
  if (!scope) return undefined;
  const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
  const sourceRoot = canonicalizeCaseOnlyPath(resolvePath(scope === "archived" ? archivedSessionsDir : sessionsDir));
  const targetRoot = resolvePath(scope === "archived" ? sessionsDir : archivedSessionsDir);
  const resolvedFile = canonicalizeCaseOnlyPath(resolvePath(filePath));
  const rel = relative(sourceRoot, resolvedFile);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  return resolvePathWithinDefaultSessions(join(targetRoot, rel), targetRoot) ?? undefined;
}

function deletedParentCounterpart(filePath: string): string | undefined {
  const scope = sessionPathScope(filePath);
  if (!scope) return undefined;
  const roots = getPiSessionRoots();
  const sourceRoot = scope === "archived" ? roots.archivedSessionsDir : roots.sessionsDir;
  const rel = relative(canonicalizeCaseOnlyPath(resolvePath(sourceRoot)), canonicalizeCaseOnlyPath(resolvePath(filePath)));
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
  const candidate = join(roots.deletedSessionsDir, rel);
  try {
    let current = roots.deletedSessionsDir;
    if (lstatSync(current).isSymbolicLink()) return undefined;
    for (const part of rel.split(sep)) {
      current = join(current, part);
      if (lstatSync(current).isSymbolicLink()) return undefined;
    }
    return lstatSync(candidate).isFile() ? candidate : undefined;
  } catch { return undefined; }
}

export function forkRelation(parentPath?: string, parentId?: string): Extract<NonNullable<SessionInfo["relation"]>, { kind: "fork" }> | undefined {
  if (!parentPath && !parentId) return undefined;
  const scope = parentPath ? sessionPathScope(parentPath) : undefined;
  const counterpart = parentPath ? counterpartSessionPath(parentPath) : undefined;
  const originStatus = parentPath && scope && existsSync(parentPath) ? scope
    : counterpart && existsSync(counterpart) ? (scope === "active" ? "archived" : "active")
      : parentPath && deletedParentCounterpart(parentPath) ? "deleted" : "unavailable";
  return { kind: "fork", ...(parentId ? { originSessionId: parentId } : {}), originStatus };
}

export function resolveParentSessionIdReadOnly(
  parentSessionPath: string,
  pathToId?: ReadonlyMap<string, string>,
  lookupCache?: Map<string, string | null>,
): string | undefined {
  const key = sessionPathKey(parentSessionPath);
  if (lookupCache?.has(key)) return lookupCache.get(key) ?? undefined;

  const resolveCandidate = (candidate: string): string | undefined => {
    const candidateKey = sessionPathKey(candidate);
    const matchesHeader = (sessionId: string): boolean => {
      try { return readSessionHeader(candidate)?.id === sessionId; } catch { return false; }
    };
    const listed = pathToId?.get(candidateKey);
    if (listed && matchesHeader(listed)) return listed;
    const cached = getPathToIdCache().get(candidateKey);
    if (cached && (!sessionPathScope(candidate) || existsSync(candidate)) && matchesHeader(cached)) return cached;
    return findSessionIdByPath(candidate);
  };

  let resolved = resolveCandidate(parentSessionPath);
  if (!resolved) {
    const counterpart = counterpartSessionPath(parentSessionPath);
    if (counterpart) resolved = resolveCandidate(counterpart);
  }
  if (!resolved) {
    const deleted = deletedParentCounterpart(parentSessionPath);
    if (deleted) {
      try { resolved = readSessionHeader(deleted)?.id; } catch { /* Deleted history is not executable. */ }
    }
  }
  lookupCache?.set(key, resolved ?? null);
  return resolved;
}

function findSessionIdByPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const scope = sessionPathScope(filePath);
  if (!scope) return undefined;
  const { sessionsDir, archivedSessionsDir } = getPiSessionRoots();
  const candidate = resolvePathWithinDefaultSessions(
    filePath,
    scope === "archived" ? resolvePath(archivedSessionsDir) : resolvePath(sessionsDir),
  );
  if (!candidate) return undefined;
  try {
    const sessionId = readSessionHeader(candidate)?.id;
    if (!sessionId) return undefined;
    cacheSessionPath(sessionId, candidate);
    return sessionId;
  } catch {
    return undefined;
  }
}

/**
 * Validate a path captured from a session catalog before using it for a
 * session-scoped operation. This avoids re-enumerating both roots when the
 * caller already selected one exact persisted file.
 */
export function resolveSessionPathAtPath(sessionId: string, candidatePath: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId) || typeof candidatePath !== "string" || candidatePath.length === 0) {
    throw new SessionPathSelectionError(sessionId);
  }
  const candidate = resolvePath(candidatePath);
  const scope = sessionPathScope(candidate);
  if (!scope) throw new SessionPathSelectionError(sessionId);
  const roots = getPiSessionRoots();
  const root = resolvePath(scope === "archived" ? roots.archivedSessionsDir : roots.sessionsDir);
  if (!resolvePathWithinDefaultSessions(candidate, root)) throw new SessionPathSelectionError(sessionId);
  let canonicalPath: string;
  try {
    canonicalPath = realpathSync(candidate);
    const canonicalRoot = realpathSync(root);
    const rel = relative(canonicalRoot, canonicalPath);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("Session path escaped its storage root");
    if (!statSync(canonicalPath).isFile() || readSessionHeader(canonicalPath)?.id !== sessionId) throw new Error("Session path identity changed");
  } catch {
    throw new SessionPathSelectionError(sessionId);
  }
  cacheSessionPath(sessionId, canonicalPath);
  return canonicalPath;
}

export async function resolveSessionPath(
  sessionId: string,
  options: ResolveSessionPathOptions = {},
): Promise<string | null> {
  const requestedArchived = options.archived;

  if (requestedArchived !== undefined) {
    if (!SESSION_ID_PATTERN.test(sessionId)) return null;
    const row = (await readSessionIdentityLookup(requestedArchived, false)).find(sessionId);
    if (!row) return null;
    cacheSessionPath(sessionId, row.path);
    return row.path;
  }

  // Runtime-owned paths outside Reader's storage roots may be cached before
  // their first flush. Keep that compatibility path, but always rescan the
  // controlled roots so active/archive duplicates cannot hide behind a cache.
  const cachedRuntimePath = getCachedSessionPath(sessionId);
  if (cachedRuntimePath && !sessionPathScope(cachedRuntimePath)) return cachedRuntimePath;

  const path = await resolveSessionPathReadOnly(sessionId, {}, false);
  if (path) cacheSessionPath(sessionId, path);
  return path;
}

/**
 * Resolve a persisted session for strict read-only integrations.
 *
 * Unlike resolveSessionPath(), this helper never refreshes the session list or
 * mutates path/list caches. It is intended for MCP safe-history reads where a
 * missing runtime must remain a pure filesystem observation.
 */
export async function resolveSessionPathReadOnly(
  sessionId: string,
  options: ResolveSessionPathOptions = {},
  requireComplete = true,
): Promise<string | null> {
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;
  if (options.archived !== undefined) return (await readSessionIdentityLookup(options.archived, requireComplete)).find(sessionId)?.path ?? null;
  const version = getSessionInventoryVersion();
  const [active, archived] = await Promise.all([readSessionIdentityLookup(false, requireComplete), readSessionIdentityLookup(true, requireComplete)]);
  const a = active.find(sessionId);
  const b = archived.find(sessionId);
  if (a && b) throw new SessionPathConflictError(sessionId);
  // One root may have been captured before a move and the other after it.
  const current = await Promise.all([active.isCurrent(), archived.isCurrent()]);
  if (!current.every(Boolean) || version !== getSessionInventoryVersion()) throw new SessionInventoryError("changed");
  return a?.path ?? b?.path ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) {
    const scope = sessionPathScope(filePath);
    if ((!scope || existsSync(filePath)) && (() => {
      try { return readSessionHeader(filePath)?.id === cached; } catch { return false; }
    })()) return cached;
    getPathToIdCache().delete(pathKey);
  }

  return findSessionIdByPath(filePath);
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const stateCache = getPathStateCache();
  const reverseCache = getPathToIdCache();
  const previousState = stateCache.get(sessionId);
  const scope = sessionPathScope(normalizedPath);
  if (scope && !existsSync(normalizedPath)) return;
  const nextState = previousState ? { ...previousState } : {};
  if (scope) nextState[scope] = normalizedPath;
  if (Object.keys(nextState).length > 0) {
    stateCache.set(sessionId, nextState);
    trimMap(stateCache, PATH_STATE_CACHE_MAX_ENTRIES);
  }

  const previousPaths = new Set<string>([
    pathCache.get(sessionId),
    previousState?.active,
    previousState?.archived,
  ].filter((path): path is string => Boolean(path)));
  for (const previousPath of previousPaths) {
    const previousPathKey = sessionPathKey(previousPath);
    const previousScope = sessionPathScope(previousPath);
    const stillIndexed = previousScope ? nextState[previousScope] === previousPath : false;
    if (previousPathKey !== pathKey && !stillIndexed && reverseCache.get(previousPathKey) === sessionId) {
      reverseCache.delete(previousPathKey);
    }
  }

  const previousSessionId = reverseCache.get(pathKey);
  if (previousSessionId && previousSessionId !== sessionId) {
    const previousOwnerPath = pathCache.get(previousSessionId);
    if (previousOwnerPath && sessionPathKey(previousOwnerPath) === pathKey) {
      pathCache.delete(previousSessionId);
    }
  }
  pathCache.set(sessionId, normalizedPath);
  trimMap(pathCache, SESSION_PATH_CACHE_MAX_ENTRIES);
  reverseCache.set(pathKey, sessionId);
  for (const indexedPath of Object.values(nextState)) {
    reverseCache.set(sessionPathKey(indexedPath), sessionId);
  }
  trimMap(reverseCache, PATH_TO_ID_CACHE_MAX_ENTRIES);
}

export function invalidateSessionPathCache(sessionId: string): void {
  const pathCache = getPathCache();
  const stateCache = getPathStateCache();
  const reverseCache = getPathToIdCache();
  const state = stateCache.get(sessionId);
  const paths = new Set<string>([
    pathCache.get(sessionId),
    state?.active,
    state?.archived,
  ].filter((path): path is string => Boolean(path)));
  pathCache.delete(sessionId);
  stateCache.delete(sessionId);
  for (const path of paths) {
    invalidateSessionReadCache(path);
    const pathKey = sessionPathKey(path);
    if (reverseCache.get(pathKey) === sessionId) reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    const maxHeaderBytes = 64 * 1024;
    let position = 0;
    let foundNewline = false;

    while (position < maxHeaderBytes && !foundNewline) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxHeaderBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      const data = buffer.subarray(0, bytesRead);
      const newlineIndex = data.indexOf(0x0a);
      chunks.push(newlineIndex === -1 ? data : data.subarray(0, newlineIndex));
      position += bytesRead;
      foundNewline = newlineIndex !== -1;
    }

    if (!foundNewline && position >= maxHeaderBytes) return null;
    const firstLine = Buffer.concat(chunks).toString("utf8").trimEnd();
    if (!firstLine) return null;
    try {
      const header = JSON.parse(firstLine) as SessionHeader;
      return header.type === "session" ? header : null;
    } catch {
      return null;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Resolve one explicitly requested session and return bounded metadata;
 * the detail route remains the authority for complete stats and relationships.
 */
export async function readSessionInfoReadOnly(sessionId: string): Promise<SessionInfo | null> {
  const filePath = await resolveSessionPathReadOnly(sessionId);
  if (!filePath) return null;
  let header: SessionHeader | null;
  let fileStat: ReturnType<typeof statSync>;
  try {
    header = readSessionHeader(filePath);
    fileStat = statSync(filePath);
  } catch {
    return null;
  }
  if (!header || header.id !== sessionId) return null;
  const displayInfo = sessionListDisplayInfo(filePath, "(no messages)");
  const projectRoot = header.cwd || "";
  const effectiveParentPath = resolveEffectiveParentSessionPath(filePath, header.parentSession);
  const relation = relationForListedSession(filePath, sessionId, undefined, effectiveParentPath, displayInfo.message);
  const headerName = (header as SessionHeader & { name?: unknown }).name;
  return {
    path: filePath,
    id: sessionId,
    cwd: header.cwd || "",
    name: typeof headerName === "string" ? headerName : undefined,
    created: safeIsoDate(header.timestamp),
    modified: fileStat.mtime.toISOString(),
    messageCount: 0,
    firstMessage: displayInfo.message,
    ...(relation ? { relation } : {}),
    ...(displayInfo.contextSourceSessionId ? { contextSourceSessionId: displayInfo.contextSourceSessionId } : {}),
    ...(sessionPathScope(filePath) === "archived" ? { archived: true } : {}),
    projectRoot,
    projectKey: projectIdentityKey(projectRoot),
    transient: false,
  };
}

interface SmCacheEntry { sm: SessionManager; fingerprint: string; bytes: number }

declare global { var __piSmCache: Map<string, SmCacheEntry> | undefined }

export const SM_CACHE_LIMITS = { maxEntries: 12, maxTotalBytes: 256 * 1024 * 1024, maxFileBytes: 64 * 1024 * 1024 };

function getSmCache(): Map<string, SmCacheEntry> {
  if (!globalThis.__piSmCache) globalThis.__piSmCache = new Map();
  return globalThis.__piSmCache;
}

function evictSmCache(cache: Map<string, SmCacheEntry>): void {
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  while (cache.size > SM_CACHE_LIMITS.maxEntries || total > SM_CACHE_LIMITS.maxTotalBytes) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    total -= cache.get(oldest)?.bytes ?? 0;
    cache.delete(oldest);
  }
}

export function invalidateSessionManagerCache(filePath?: string): void {
  const cache = getSmCache();
  if (filePath === undefined) cache.clear();
  else cache.delete(sessionPathKey(filePath));
}

export function openSessionManager(filePath: string, options: { mutable?: boolean } = {}): SessionManager {
  if (options.mutable) return SessionManager.open(filePath, undefined);
  const cache = getSmCache();
  const key = sessionPathKey(filePath);
  let stats: ReturnType<typeof statSync>;
  try { stats = statSync(filePath); } catch { cache.delete(key); return SessionManager.open(filePath, undefined); }
  const fingerprint = `${stats.size}:${stats.mtimeMs}`;
  const cached = cache.get(key);
  if (cached?.fingerprint === fingerprint) {
    cache.delete(key); cache.set(key, cached); return cached.sm;
  }
  const sm = SessionManager.open(filePath, undefined);
  if (stats.size > SM_CACHE_LIMITS.maxFileBytes) { cache.delete(key); return sm; }
  cache.set(key, { sm, fingerprint, bytes: stats.size });
  evictSmCache(cache);
  return sm;
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  return [...getSessionReadSnapshot(filePath).entries];
}

export async function getSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  return getSessionReadEntry(filePath, entryId);
}

export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  /** Replace large historical tool-result text with an on-demand preview. */
  deferToolResultText?: boolean;
  /** Return only the most recent active-branch entries when supplied. */
  tail?: number;
  /** When paginating backward, exclude the cursor entry from the next page. */
  excludeLeaf?: boolean;
  /** Session id used to build lazy URLs for historical tool-result images. */
  sessionId?: string;
}

export function parseSessionTail(rawTail: string | null, hasBefore: boolean): number | undefined {
  if (rawTail === null && !hasBefore) return undefined;
  const parsed = Number.parseInt(rawTail ?? "50", 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.min(1000, Math.max(1, parsed));
}

export function buildSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf } = options;
  const sliced = tail && tail > 0
    ? sliceActiveBranch(entries, leafId ?? null, tail, excludeLeaf)
    : entries;
  const branch = getSessionBranchEntries(entries, leafId);
  const displaySelection = selectInitialDisplaySlice(entries, leafId, sliced, tail, excludeLeaf);
  const displaySlice = displaySelection.entries;
  // "Earlier history" means history older than the returned page, measured from
  // the page's own first entry — the page can begin with a compaction card, and
  // an empty page (paginating past the root) has nothing older by definition.
  // A raw tail that only truncates tool traffic inside the current turn is not
  // earlier conversation and must not create a history button for one Q&A.
  const pageHead = displaySlice[0];
  const pageHeadIndex = pageHead ? branch.findIndex((entry) => entry.id === pageHead.id) : -1;
  const hasMore = Boolean(
    tail
      && tail > 0
      && pageHeadIndex > 0
      && branch.slice(0, pageHeadIndex).some((entry) => isUiHistoryEntry(entry)),
  );
  const fullById = new Map<string, SessionEntry>();
  const slicedById = new Map<string, SessionEntry>();
  for (const e of entries) fullById.set(e.id, e);
  for (const e of displaySlice) slicedById.set(e.id, e);

  const piCtx = piBuildSessionContext(
    // SAFETY: SDK selection uses the shared JSONL entry fields; UI message normalization happens below.
    entries as unknown as PiSessionEntry[],
    leafId,
    // SAFETY: this index contains those same SDK-compatible entry objects, keyed by their unchanged ids.
    fullById as unknown as Map<string, PiSessionEntry>,
  );

  // For the bounded display path, keep the complete UI page rather than asking
  // the SDK to rebuild a model context and then filtering it. The SDK is
  // allowed to remove entries before a compaction's firstKeptEntryId; that is
  // correct for the next model request but wrong for the reader's transcript.
  // Order the active branch using the display-only compaction rules, then keep
  // only this page's entries. The page cursor still follows the raw slice.
  const resolvedLeafId = leafId === undefined ? entries.at(-1)?.id ?? null : leafId;
  const contextLeafId = excludeLeaf
    ? (resolvedLeafId ? fullById.get(resolvedLeafId)?.parentId ?? null : null)
    : resolvedLeafId;
  const boundedDisplayEntries = tail && tail > 0
    ? getSessionDisplayEntries(entries, leafId).filter((entry) => slicedById.has(entry.id))
    : null;
  const contextEntries = sliced.length === 0
    ? []
    : boundedDisplayEntries
      ? boundedDisplayEntries
      : piBuildContextEntries(
          // SAFETY: SDK display selection reads the same persisted id/parent/type fields, not a different message representation.
          entries as unknown as PiSessionEntry[],
          contextLeafId,
          // SAFETY: map values are exactly the entries supplied to SDK selection above.
          fullById as unknown as Map<string, PiSessionEntry>,
        ).filter((entry) => slicedById.has(entry.id));

  // Convert the SDK-selected context entries and their IDs together. This keeps
  // fork/navigation targets aligned while preserving pi's compaction ordering.
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of contextEntries) {
    // SAFETY: SDK-selected entries retain the original JSONL wire shape; entryToUiMessage normalizes their messages.
    const localEntry = entry as unknown as SessionEntry;
    const m = entryToUiMessage(localEntry, options);
    if (m) {
      messages.push(m);
      entryIds.push(localEntry.id);
    }
  }

  return {
    messages,
    entryIds,
    thinkingLevel: piCtx.thinkingLevel,
    model: piCtx.model,
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
  };
}

function isTurnAnchorEntry(entry: SessionEntry, byId?: Map<string, SessionEntry>): boolean {
  if (entry.type === "compaction") {
    // A compaction directly following a user message or root is its own turn anchor.
    // However, a mid-turn compaction occurring after tool results/assistant process
    // belongs to the ongoing turn and must anchor back to the initiating user prompt.
    if (byId && entry.parentId) {
      const parent = byId.get(entry.parentId);
      if (parent && parent.type === "message" && parent.message.role !== "user") {
        return false;
      }
    }
    return true;
  }
  if (entry.type === "branch_summary") return Boolean(entry.summary);
  return entry.type === "message" && entry.message.role === "user";
}

/**
 * Extract the active parent chain iteratively, avoiding recursion on long linear sessions.
 */
export function sliceActiveBranch(
  entries: SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
): SessionEntry[] {
  if (tail <= 0) return entries;
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  let leaf = leafId ? byId.get(leafId) : entries[entries.length - 1];
  if (excludeLeaf) leaf = leaf?.parentId ? byId.get(leaf.parentId) : undefined;
  if (!leaf) return [];

  const chain: SessionEntry[] = [];
  let current: SessionEntry | undefined = leaf;
  while (current && chain.length < tail) {
    chain.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  chain.reverse();

  // Keep the newest logical turn anchored without allowing one giant turn to
  // defeat the caller's bound. If the anchor is older than the requested page,
  // retain it and the newest tail - 1 entries.
  if (tail > 1 && chain.length > 0 && !isTurnAnchorEntry(chain[0], byId)) {
    let parentId = chain[0].parentId;
    let anchor: SessionEntry | undefined;
    while (parentId) {
      const parent = byId.get(parentId);
      if (!parent) break;
      if (isTurnAnchorEntry(parent, byId)) {
        anchor = parent;
        break;
      }
      parentId = parent.parentId;
    }
    if (anchor) chain.splice(0, chain.length, anchor, ...chain.slice(-(tail - 1)));
  }

  return chain;
}

/**
 * Select the initial display range without changing backward pagination. With
 * two or more compactions, start at the second newest one; with one, show the
 * complete active branch so its pre-compaction history remains reachable.
 */
/**
 * Keep the newest compaction card beside the bounded page.
 *
 * The page itself stays a plain tail of `tail` entries; only the compaction
 * card that summarizes the hidden prefix is added in front of it, so the reader
 * still sees "what came before this page" without the whole transcript. Earlier
 * history loads page by page, and the minimap control loads the entire branch
 * on request.
 */
function selectInitialDisplaySlice(
  entries: SessionEntry[],
  leafId: string | null | undefined,
  sliced: SessionEntry[],
  tail: number | undefined,
  excludeLeaf: boolean | undefined,
): { entries: SessionEntry[]; carriesCard: boolean } {
  if (!tail || tail <= 0 || excludeLeaf || sliced.length === 0) {
    return { entries: sliced, carriesCard: false };
  }

  const orderedBranch = getSessionDisplayEntries(entries, leafId);
  let newestCompaction = -1;
  for (let index = orderedBranch.length - 1; index >= 0; index -= 1) {
    if (orderedBranch[index].type === "compaction") { newestCompaction = index; break; }
  }
  if (newestCompaction < 0) return { entries: sliced, carriesCard: false };

  const compaction = orderedBranch[newestCompaction];
  if (sliced.some((entry) => entry.id === compaction.id)) {
    return { entries: sliced, carriesCard: false };
  }
  // The card only annotates a hidden prefix when the bounded page lies strictly
  // after the compaction. If the page already starts at or before the compaction
  // (e.g. mid-turn compaction where sliceActiveBranch anchored to the turn's
  // initiating user prompt), prepending the compaction would invert causality
  // and display the summary above the very question it compacted.
  const sliceHeadIndex = orderedBranch.findIndex((entry) => entry.id === sliced[0].id);
  if (sliceHeadIndex < 0 || sliceHeadIndex <= newestCompaction) {
    return { entries: sliced, carriesCard: false };
  }
  // The page keeps its own tail; the card only annotates the hidden prefix. The
  // order comes from this assembled page, so the SDK page filter must not run
  // over it: that filter drops page entries whose kept boundary lies outside
  // the page, which would silently remove a user message from the transcript.
  return { entries: [compaction, ...sliced], carriesCard: true };
}

/**
 * Return the raw parent chain for a selected leaf, in transcript order.
 *
 * The SDK context intentionally removes entries before compaction. The reader
 * uses this separate chain only for an explicit display action, so expanding
 * history never changes what the agent will send to a model.
 */
export function getSessionBranchEntries(entries: SessionEntry[], leafId?: string | null): SessionEntry[] {
  if (leafId === null) return [];

  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  let currentId: string | null | undefined = leafId ?? entries[entries.length - 1]?.id;
  const reversed: SessionEntry[] = [];
  const seen = new Set<string>();
  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const entry = byId.get(currentId);
    if (!entry) break;
    reversed.push(entry);
    currentId = entry.parentId;
  }
  reversed.reverse();
  return reversed;
}

export interface SessionBranchSettings {
  thinkingLevel: string;
  model: { provider: string; modelId: string } | null;
}

/** Read branch settings without building or returning the transcript message projection. */
export function getSessionBranchSettings(
  entries: SessionEntry[],
  leafId?: string | null,
  branchEntries?: readonly SessionEntry[],
): SessionBranchSettings {
  let thinkingLevel = "auto";
  let model: SessionBranchSettings["model"] = null;
  for (const entry of branchEntries ?? getSessionBranchEntries(entries, leafId)) {
    if (entry.type === "thinking_level_change") thinkingLevel = entry.thinkingLevel;
    else if (entry.type === "model_change") model = { provider: entry.provider, modelId: entry.modelId };
  }
  return { thinkingLevel, model };
}

/**
 * Return durable terminology results attached to user entries on selected
 * branch. Custom job entries themselves stay out of SessionContext.messages.
 */
export function getQuestionAnalysisJobsForBranch(
  entries: SessionEntry[],
  leafId?: string | null,
  branchEntries?: readonly SessionEntry[],
): QuestionAnalysisJobView[] {
  const targetEntryIds = new Set((branchEntries ?? getSessionBranchEntries(entries, leafId)).map((entry) => entry.id));
  return latestQuestionAnalysisJobs(entries, targetEntryIds).map(toQuestionAnalysisJobView);
}

/**
 * Return composer-attached terminology snapshots for user entries on the
 * selected branch (display-only; same storage rules as question jobs).
 */
export function getQuestionDraftViewsForBranch(
  entries: SessionEntry[],
  leafId?: string | null,
  branchEntries?: readonly SessionEntry[],
): Map<string, QuestionDraftView> {
  const targetEntryIds = new Set((branchEntries ?? getSessionBranchEntries(entries, leafId)).map((entry) => entry.id));
  return draftViewByTarget(entries, targetEntryIds);
}

/**
 * Compaction entries are stored after pre-compaction work; display them before
 * the entry identified by firstKeptEntryId so full history matches SDK order.
 */
function orderFullDisplayEntries(entries: SessionEntry[]): SessionEntry[] {
  const entryIds = new Set(entries.map((entry) => entry.id));
  const compactionsBefore = new Map<string, SessionEntry[]>();
  const movedCompactionIds = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "compaction" || !entryIds.has(entry.firstKeptEntryId)) continue;
    const list = compactionsBefore.get(entry.firstKeptEntryId);
    if (list) list.push(entry);
    else compactionsBefore.set(entry.firstKeptEntryId, [entry]);
    movedCompactionIds.add(entry.id);
  }

  const ordered: SessionEntry[] = [];
  for (const entry of entries) {
    ordered.push(...(compactionsBefore.get(entry.id) ?? []));
    if (entry.type !== "compaction" || !movedCompactionIds.has(entry.id)) ordered.push(entry);
  }
  return ordered;
}

/** The reader's display timeline, independent of the SDK's compacted model context. */
export function getSessionDisplayEntries(entries: SessionEntry[], leafId?: string | null): SessionEntry[] {
  return orderFullDisplayEntries(getSessionBranchEntries(entries, leafId)).filter(isUiHistoryEntry);
}

/** Build a display-only context containing every UI message on the selected branch. */
export function buildFullSessionContext(
  entries: SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);

  // SAFETY: these persisted records share the SDK entry wire fields and are normalized only for UI output.
  const piEntries = entries as unknown as PiSessionEntry[];
  // SAFETY: byId indexes those same records; it does not synthesize a second entry representation.
  const piCtx = piBuildSessionContext(piEntries, leafId, byId as unknown as Map<string, PiSessionEntry>);
  const messages: AgentMessage[] = [];
  const entryIds: string[] = [];
  for (const entry of getSessionDisplayEntries(entries, leafId)) {
    const message = entryToUiMessage(entry, options);
    if (!message) continue;
    messages.push(message);
    entryIds.push(entry.id);
  }

  return {
    messages,
    entryIds,
    thinkingLevel: piCtx.thinkingLevel,
    model: piCtx.model,
  };
}

/**
 * Build one progressive display-history page. `beforeEntryId` is the first
 * currently visible entry; reveal the previous compaction and everything after
 * it, or the whole branch when no earlier compaction remains.
 */
export function buildHistoryStepContext(
  entries: SessionEntry[],
  leafId: string | null | undefined,
  beforeEntryId: string,
  options: BuildSessionContextOptions = {},
): { context: SessionContext; history: SessionHistoryInfo } {
  const full = buildFullSessionContext(entries, leafId, options);
  const beforeIndex = full.entryIds.indexOf(beforeEntryId);
  if (beforeIndex < 0) throw new Error("historyBefore entry is not on the selected branch");

  let startIndex = 0;
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const message = full.messages[index];
    if (message?.role === "custom" && message.customType === "compaction") {
      startIndex = index;
      break;
    }
  }

  const hasCompaction = full.messages
    .some((message) => message.role === "custom" && message.customType === "compaction");

  return {
    context: {
      ...full,
      messages: full.messages.slice(startIndex),
      entryIds: full.entryIds.slice(startIndex),
    },
    history: {
      hasEarlierHistory: startIndex > 0,
      hasCompaction,
      totalMessages: full.messages.length,
    },
  };
}

function isUiHistoryEntry(entry: SessionEntry): boolean {
  return (entry.type === "message" && entry.message.role !== "system")
    || entry.type === "compaction"
    || (entry.type === "custom_message" && entry.display !== false)
    || (entry.type === "branch_summary" && Boolean(entry.summary));
}

export function buildSessionHistoryInfo(
  entries: SessionEntry[],
  leafId: string | null | undefined,
  context: SessionContext,
): SessionHistoryInfo {
  const visibleContextIds = new Set(context.entryIds);
  let hasEarlierHistory = false;
  let hasCompaction = false;
  let totalMessages = 0;
  for (const entry of getSessionBranchEntries(entries, leafId)) {
    if (!isUiHistoryEntry(entry)) continue;
    totalMessages += 1;
    if (entry.type === "compaction") hasCompaction = true;
    if (!visibleContextIds.has(entry.id)) hasEarlierHistory = true;
  }
  return {
    hasEarlierHistory,
    hasCompaction,
    totalMessages,
  };
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return { bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding), mime };
}

function deferToolResultBase64Images(message: AgentMessage, sessionId: string | undefined, entryId: string): AgentMessage {
  if (message.role !== "toolResult") return message;

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.flatMap((block, blockIndex) => {
    const image = base64ImageInfo(block);
    if (!image) return [block];

    if (
      sessionId
      && image.mime
      && TOOL_RESULT_IMAGE_MIMES.has(image.mime)
      && image.bytes > 0
      && image.bytes <= MAX_TOOL_RESULT_IMAGE_BYTES
    ) {
      const source: ImageContent["source"] = {
        type: "url",
        media_type: image.mime,
        url: `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/tool-result-image?blockIndex=${blockIndex}&v=${HISTORY_IMAGE_CACHE_VERSION}`,
      };
      return [{ type: "image", source } satisfies ImageContent];
    }

    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return [];
  });
  if (omitted === 0) return { ...message, content };

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

const MAX_INLINE_TOOL_RESULT_CHARS = 24_000;

function deferLargeToolResultText(message: AgentMessage, sessionId: string | undefined, entryId: string): AgentMessage {
  if (message.role !== "toolResult" || !sessionId) return message;

  const textChars = message.content.reduce((total, block) => (
    block.type === "text" ? total + block.text.length : total
  ), 0);
  if (textChars <= MAX_INLINE_TOOL_RESULT_CHARS) return message;

  let remaining = MAX_INLINE_TOOL_RESULT_CHARS;
  let keptChars = 0;
  const content: (TextContent | ImageContent)[] = [];
  for (const block of message.content) {
    if (block.type !== "text") {
      content.push(block);
      continue;
    }
    if (remaining <= 0) continue;
    const text = block.text.slice(0, remaining);
    remaining -= text.length;
    keptChars += text.length;
    if (text) content.push({ type: "text", text });
  }
  content.push({
    type: "text",
    text: `\n\n[Tool result truncated for initial load: ${textChars - keptChars} characters omitted]`,
  } satisfies TextContent);
  return { ...message, content, deferredText: true, entryId };
}

function deferLargeCustomMessageContent(
  content: string | (TextContent | ImageContent)[],
): string | (TextContent | ImageContent)[] {
  if (typeof content === "string") {
    if (content.length <= MAX_INLINE_TOOL_RESULT_CHARS) return content;
    const kept = content.slice(0, MAX_INLINE_TOOL_RESULT_CHARS);
    const omitted = content.length - MAX_INLINE_TOOL_RESULT_CHARS;
    return `${kept}\n\n[Custom message content truncated for initial load: ${omitted} characters omitted]`;
  }
  if (Array.isArray(content)) {
    let totalChars = 0;
    for (const block of content) {
      if (block.type === "text" && typeof block.text === "string") {
        totalChars += block.text.length;
      }
    }
    if (totalChars <= MAX_INLINE_TOOL_RESULT_CHARS) return content;
    let remaining = MAX_INLINE_TOOL_RESULT_CHARS;
    let keptChars = 0;
    const truncated: (TextContent | ImageContent)[] = [];
    for (const block of content) {
      if (block.type !== "text") {
        truncated.push(block);
        continue;
      }
      if (remaining <= 0) continue;
      const text = block.text.slice(0, remaining);
      remaining -= text.length;
      keptChars += text.length;
      if (text) truncated.push({ ...block, text });
    }
    truncated.push({
      type: "text",
      text: `\n\n[Custom message content truncated for initial load: ${totalChars - keptChars} characters omitted]`,
    });
    return truncated;
  }
  return content;
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
export function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      if (entry.message.role === "system") return null;
      let message = options.deferToolResultImages
        ? deferToolResultBase64Images(normalizeToolCalls(entry.message), options.sessionId, entry.id)
        : normalizeToolCalls(entry.message);
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (options.deferToolResultText) {
        message = deferLargeToolResultText(message, options.sessionId, entry.id);
      }
      const entryTimestamp = parseEntryTimestamp(entry.timestamp);
      if (entryTimestamp !== undefined) {
        message = {
          ...message,
          entryTimestamp,
          ...(message.role === "user" ? { displayTimestamp: entryTimestamp } : {}),
        };
      }
      if (message.role !== "assistant") return message;
      if (!options.deferThinking) return message;
      return {
        ...message,
        content: message.content.map((block) => (
          block.type === "thinking"
            && typeof block.thinking === "string"
            && block.thinking.trim() !== ""
            ? { type: "thinking", thinking: "", deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: options.deferToolResultText ? deferLargeCustomMessageContent(entry.content) : entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
