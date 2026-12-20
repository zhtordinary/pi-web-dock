import { randomBytes, randomUUID } from "crypto";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { dirname, resolve } from "path";
import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";
import { readSessionId } from "./session-archive";
import { forkSessionName, sessionDisplayTitle } from "./session-fork-name";
import { scanSessionFileInfo } from "./session-list-scanner";
import { readSubagentRun } from "./subagents";
import { SIDE_BOUNDARY_MESSAGE_TYPE, SIDE_SESSION_NAME } from "./session-family.ts";
import { appendClearedSessionToolSelection, appendSessionToolSelection, readSessionToolSelectionState, TOOL_SELECTION_TYPE, type SessionToolSelectionState } from "./session-tool-selection";
import { appendSessionFastMode, readSessionFastMode, type FastModeSelection } from "./fast-mode";
import { createSideBoundaryEntry, createSideMetadataEntry, hasSideMetadata, readSideRelation, SIDE_META_TYPE } from "./side-session";
import { promptCacheLineageForCopy, PROMPT_CACHE_LINEAGE_HEADER, readPromptCacheLineage } from "./prompt-cache-lineage";
import { writeUnflushedSession } from "./session-file-write";
import type { SessionEntry } from "./types";

/**
 * The sidebar's Fork: pi's `/clone` (a copy of the current branch, positioned
 * at its leaf) done on disk, so it never needs, starts or touches an
 * AgentSession and works while the source runs. Unlike `/clone`, the copy is
 * named: the source's title plus a short random suffix (session-fork-name.ts).
 */

export type SessionForkRefusal = "not_found" | "unsaved" | "empty" | "subagent" | "side" | "cwd-invalid" | "cwd-exists" | "cleanup-unknown";

export class SessionForkError extends Error {
  constructor(readonly code: SessionForkRefusal, message: string) {
    super(message);
    this.name = "SessionForkError";
  }
}

/** The session list's first message for a session with no user text (scanSessionFileInfo()). */
const NO_USER_TEXT = "(no messages)";

export interface SessionBranchCopyMetadata {
  promptCacheLineage: string | undefined;
  toolSelection: SessionToolSelectionState;
  fastMode: FastModeSelection;
}

/** Capture the source-wide metadata that every same-directory branch must inherit. */
export function readSessionBranchCopyMetadata(
  sourceSessionId: string,
  sourceHeader: unknown,
  sourceEntries: readonly SessionEntry[],
): SessionBranchCopyMetadata {
  return {
    promptCacheLineage: promptCacheLineageForCopy(sourceSessionId, sourceHeader),
    toolSelection: readSessionToolSelectionState(sourceEntries),
    fastMode: readSessionFastMode(sourceEntries),
  };
}

function sameToolSelectionState(a: SessionToolSelectionState, b: SessionToolSelectionState): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind !== "policy" || (
    b.kind === "policy"
    && a.policy.strict === b.policy.strict
    && a.policy.tools.length === b.policy.tools.length
    && a.policy.tools.every((tool, index) => tool === b.policy.tools[index])
  );
}

type UsageEvent = Record<string, unknown>;
type PersistedEntry = Record<string, unknown> & { id?: unknown; message?: unknown; data?: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function copiedUsageEvent(value: unknown, sourceSessionId: string, sourceEntryId: string): UsageEvent | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.id !== "string" || !value.id.trim()) return undefined;
  const sourceSession = typeof value.sourceSessionId === "string" ? value.sourceSessionId.trim() : "";
  const sourceEntry = typeof value.sourceEntryId === "string" ? value.sourceEntryId.trim() : "";
  return {
    ...value,
    relation: "copy",
    ...(sourceSession && sourceEntry ? { sourceSessionId: sourceSession, sourceEntryId: sourceEntry } : { sourceSessionId, sourceEntryId }),
  } satisfies UsageEvent;
}

function rewriteUsageEventLocation(value: unknown, sourceSessionId: string, sourceEntryId: string): { value: unknown; changed: boolean } {
  if (!isRecord(value)) return { value, changed: false };
  const event = copiedUsageEvent(value.usageEvent, sourceSessionId, sourceEntryId);
  if (!event) return { value, changed: false };
  return { value: { ...value, usageEvent: event }, changed: true };
}

/** Rewrite only the child copy; the source entries passed here are never mutated. */
export function rewriteCopiedUsageProvenance(entries: readonly SessionEntry[], sourceSessionId: string): SessionEntry[] {
  return (entries as unknown as readonly PersistedEntry[]).map((entry) => {
    const sourceEntryId = typeof entry.id === "string" ? entry.id.trim() : "";
    if (!sourceEntryId) return entry as unknown as SessionEntry;
    let next: PersistedEntry = entry;
    let changed = false;
    const rewrite = (location: unknown) => {
      const result = rewriteUsageEventLocation(location, sourceSessionId, sourceEntryId);
      if (result.changed) changed = true;
      return result.value;
    };
    const entryResult = rewriteUsageEventLocation(next, sourceSessionId, sourceEntryId);
    if (entryResult.changed) { next = entryResult.value as PersistedEntry; changed = true; }
    if (isRecord(next.message)) {
      const message = rewrite(next.message);
      if (message !== next.message) next = { ...next, message };
    }
    if (isRecord(next.data)) {
      const data = rewrite(next.data);
      if (data !== next.data) next = { ...next, data };
    }
    return changed ? next as unknown as SessionEntry : entry as unknown as SessionEntry;
  });
}

function rewriteCopiedUsageFile(path: string, sourceSessionId: string): void {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n");
  if (lines.length < 2) return;
  const header = lines.shift()!;
  const entries = lines.map((line) => JSON.parse(line) as SessionEntry);
  const rewritten = rewriteCopiedUsageProvenance(entries, sourceSessionId);
  writeFileSync(path, [header, ...rewritten.map((entry) => JSON.stringify(entry))].join("\n") + "\n", { encoding: "utf8" });
}

/** Apply source-wide branch metadata without changing the source or child identity. */
export function syncSessionBranchCopyMetadata(
  manager: SessionManager,
  metadata: SessionBranchCopyMetadata,
): void {
  const childHeader = manager.getHeader() as (Record<string, unknown> & { type?: string }) | null;
  if (childHeader && metadata.promptCacheLineage && readPromptCacheLineage(childHeader) !== metadata.promptCacheLineage) {
    childHeader[PROMPT_CACHE_LINEAGE_HEADER] = metadata.promptCacheLineage;
  }
  // SAFETY: SessionManager entries use the same persisted SessionEntry wire shape as Reader.
  const branchEntries = manager.getEntries() as unknown as SessionEntry[];
  const branchToolSelection = readSessionToolSelectionState(branchEntries);
  if (!sameToolSelectionState(metadata.toolSelection, branchToolSelection)) {
    if (metadata.toolSelection.kind === "policy") {
      appendSessionToolSelection(manager, metadata.toolSelection.policy.tools, {
        strict: metadata.toolSelection.policy.strict,
      });
    } else if (metadata.toolSelection.kind === "cleared" || branchToolSelection.kind === "policy") {
      appendClearedSessionToolSelection(manager);
    }
  }
  if (readSessionFastMode(branchEntries) !== metadata.fastMode) appendSessionFastMode(manager, metadata.fastMode);

  // SessionManager persists custom entries itself; a header mutation needs the
  // same complete rewrite used by Pi's migration path.
  const path = manager.getSessionFile();
  if (childHeader && path && existsSync(path)) {
    const content = [childHeader, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    writeFileSync(path, content, { encoding: "utf8" });
  }
}

/**
 * The title the sidebar shows for the source, read as the session list reads
 * its row: the newest `session_info` name in the file, else its first user
 * message. Null when the source has neither (shell-only, or only images from
 * its user): the list's "(no messages)" placeholder is no title to keep, and
 * the copy is left unnamed, to take its first real message as pi's `/clone`
 * would. Undefined when the file cannot be read (not written yet) or the
 * title is blank.
 */
export async function readForkSourceTitle(sourcePath: string): Promise<string | null | undefined> {
  const scanned = await scanSessionFileInfo(sourcePath);
  if (!scanned) return undefined;
  if (!scanned.name && scanned.firstMessage === NO_USER_TEXT) return null;
  return sessionDisplayTitle(scanned).trim() || undefined;
}

/**
 * Copies the branch that ends at the leaf into a new session file beside the
 * source (same directory and cwd, header `parentSession` = the source) and
 * names the copy after `sourceTitle` (readForkSourceTitle(); without one, or
 * with a blank one, after the source's id, as a row with no title shows it)
 * plus 4 random hex digits; `sourceTitle` null leaves the copy unnamed.
 * `liveLeafId` is an open wrapper's leaf (null: its leaf was reset before the
 * first entry); undefined means the file's own leaf, its last entry.
 *
 * Only entries already on disk are copied: pi appends each finished entry
 * synchronously in this process, so a run in progress contributes what it has
 * finished. Opens its own SessionManager, because createBranchedSession()
 * repoints the instance it runs on: never the cached reader of
 * openSessionManager() nor a wrapper's. The name is a `session_info` entry
 * appended on that instance, as a rename appends one, so only the copy gets
 * it. pi's open-time migration may rewrite an old-version source, as viewing
 * it does; the source is otherwise unchanged.
 */
export function forkSessionBranch(
  sourcePath: string,
  liveLeafId?: string | null,
  sourceTitle?: string | null,
): { sessionId: string; path: string; name: string | undefined } {
  return copySessionBranch(sourcePath, liveLeafId, (manager) => (sourceTitle === null ? undefined : forkSessionName(
    sourceTitle?.trim() || manager.getSessionId().slice(0, 12),
    randomBytes(2).toString("hex"),
    typeof manager.getHeader()?.parentSession === "string",
  )));
}

/**
 * The same copy as a side chat (ADR 0007, `lib/side-session.ts`): the metadata
 * entry goes directly after the header, where the list's bounded head read
 * finds it, with the first copied entry chained under it, and the hidden
 * boundary message goes last, as the new leaf. The copied branch already
 * carries the source-wide tool and response-speed policy; Side adds no runtime
 * tool pin of its own. The copy is brand new and has no wrapper yet, so this is
 * the only rewrite it ever gets.
 */
export function createSideSession(
  sourcePath: string,
  liveLeafId?: string | null,
  name: string = SIDE_SESSION_NAME,
): { sessionId: string; path: string } {
  const parentId = readSessionId(sourcePath);
  if (!parentId) throw new SessionForkError(liveLeafId !== undefined ? "unsaved" : "not_found", "Session not found or not saved");
  const release = acquireSessionLifecycleLease(getAgentDir(), parentId, "shared");
  try {
    if (readSessionId(sourcePath) !== parentId) throw new SessionForkError("not_found", "Session changed before creating side chat");
    const copy = copySessionBranch(sourcePath, liveLeafId, () => name);
    try {
      const [header, first, ...rest] = readFileSync(copy.path, "utf8").trimEnd().split("\n");
      const firstEntry = JSON.parse(first) as { parentId?: string | null };
      const metadata = createSideMetadataEntry(copy.sourceSessionId, `side-${randomUUID()}`, firstEntry.parentId ?? null);
      firstEntry.parentId = metadata.id;
      const leaf = JSON.parse(rest.at(-1) ?? first) as { id: string };
      const boundary = createSideBoundaryEntry(`side-boundary-${randomUUID()}`, leaf.id);
      writeFileSync(copy.path, [header, JSON.stringify(metadata), JSON.stringify(firstEntry), ...rest, JSON.stringify(boundary)].join("\n") + "\n", { encoding: "utf8" });
      return { sessionId: copy.sessionId, path: copy.path };
    } catch (error) {
      removeCreatedSessionFile(copy.path, sourcePath);
      throw error;
    }
  } finally { release(); }
}

/** Create a visible normal fork from a hidden side session without changing the source. */
export function promoteSideSession(
  sourcePath: string,
  liveLeafId?: string | null,
  sourceTitle?: string | null,
): { sessionId: string; path: string; name: string | undefined } {
  const copy = copySessionBranch(sourcePath, liveLeafId, (manager) => (sourceTitle === null ? undefined : forkSessionName(
    sourceTitle?.trim() || manager.getSessionId().slice(0, 12),
    randomBytes(2).toString("hex"),
    typeof manager.getHeader()?.parentSession === "string",
  )), true);
  const lines = readFileSync(copy.path, "utf8").trimEnd().split("\n");
  const header = JSON.parse(lines.shift() ?? "null") as Record<string, unknown>;
  const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const removedIds = new Set(entries.filter((entry) => isSideOnlyEntry(entry)).map((entry) => String(entry.id)));
  const byId = new Map(entries.map((entry) => [String(entry.id), entry]));
  const retained = entries.filter((entry) => !isSideOnlyEntry(entry));
  for (const entry of retained) {
    let parentId = typeof entry.parentId === "string" ? entry.parentId : null;
    while (parentId && removedIds.has(parentId)) {
      parentId = typeof byId.get(parentId)?.parentId === "string" ? String(byId.get(parentId)?.parentId) : null;
    }
    entry.parentId = parentId;
  }
  writeFileSync(copy.path, [JSON.stringify(header), ...retained.map((entry) => JSON.stringify(entry))].join("\n") + "\n", { encoding: "utf8" });
  return { sessionId: copy.sessionId, path: copy.path, name: copy.name };
}

function isSideOnlyEntry(entry: Record<string, unknown>): boolean {
  if (entry.type === "custom" && entry.customType === SIDE_META_TYPE) return true;
  if ((entry.type === "custom" || entry.type === "custom_message") && entry.customType === SIDE_BOUNDARY_MESSAGE_TYPE) return true;
  return entry.type === "custom"
    && entry.customType === TOOL_SELECTION_TYPE
    && typeof entry.id === "string"
    && entry.id.startsWith("side-tools-");
}

/**
 * Fork a whole ordinary session into a selected directory when its recorded
 * cwd is gone. The source stays untouched and side/subagent sessions remain
 * refused so their hidden family boundaries cannot leak into a normal fork.
 */
export function forkSessionIntoCwd(sourcePath: string, targetCwd: string): { sessionId: string; path: string } {
  if (!existsSync(sourcePath)) throw new SessionForkError("not_found", "Session not found");
  let targetIsDirectory = false;
  try { targetIsDirectory = statSync(targetCwd).isDirectory(); } catch { /* report below */ }
  if (!targetIsDirectory) throw new SessionForkError("cwd-invalid", `Directory does not exist: ${targetCwd}`);

  const source = SessionManager.open(sourcePath, dirname(sourcePath));
  const sourceCwd = source.getCwd();
  if (sourceCwd && existsSync(sourceCwd)) {
    throw new SessionForkError("cwd-exists", `The session's folder still exists: ${sourceCwd}`);
  }
  // SAFETY: SessionManager entries use the same persisted SessionEntry wire shape as Reader.
  const entries = source.getEntries() as unknown as SessionEntry[];
  if (readSubagentRun(entries, "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  if (hasSideMetadata(entries)) throw new SessionForkError("side", "A side chat cannot be forked");
  if (!entries.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }

  const fork = SessionManager.forkFrom(sourcePath, targetCwd);
  const path = fork.getSessionFile();
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  rewriteCopiedUsageFile(path, source.getSessionId());
  return { sessionId: fork.getSessionId(), path };
}

function removeCreatedSessionFile(path: string | undefined, sourcePath: string): void {
  if (!path || resolve(path) === resolve(sourcePath)) return;
  try {
    if (existsSync(path)) unlinkSync(path);
    if (existsSync(path)) throw new Error("created session file still exists after removal");
  } catch (error) {
    throw new SessionForkError("cleanup-unknown", `Could not confirm removal of the rejected session file: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function copySessionBranch(
  sourcePath: string,
  liveLeafId: string | null | undefined,
  nameFor: (source: SessionManager) => string | undefined,
  allowSide = false,
): { sessionId: string; path: string; name: string | undefined; sourceSessionId: string } {
  const live = liveLeafId !== undefined;
  let createdPath: string | undefined;
  // SessionManager.open() of a missing path silently starts an empty session.
  if (!existsSync(sourcePath)) {
    throw live
      ? new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.")
      : new SessionForkError("not_found", "Session not found");
  }
  // Keep branches beside the source; pi 1.8 no longer infers this from open().
  const manager = SessionManager.open(sourcePath, dirname(sourcePath));
  const leafId = live ? liveLeafId : manager.getLeafId();
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  // The wrapper's leaf is an entry not written yet.
  if (!manager.getEntry(leafId)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }

  const branch = manager.getBranch(leafId);
  // A copy carrying a subagent's metadata would be read as that subagent and
  // folded, out of sight, into its parent's family.
  // SAFETY: SessionManager branch entries use the same persisted SessionEntry wire shape as Reader.
  const branchEntries = branch as unknown as SessionEntry[];
  if (readSubagentRun(branchEntries, "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  // SAFETY: SessionManager branch entries use the same persisted SessionEntry wire shape as Reader.
  // The cast only narrows the SDK's structurally compatible persisted entries.
  const sideEntries = branch as unknown as SessionEntry[];
  const hasSide = hasSideMetadata(sideEntries);
  const sideRelation = readSideRelation(sideEntries);
  if (hasSide && !sideRelation) {
    throw new SessionForkError("side", "Invalid side metadata cannot be forked");
  }
  if (sideRelation && !allowSide) {
    throw new SessionForkError("side", "A side chat can only be promoted to a visible session");
  }
  if (allowSide && !sideRelation) {
    throw new SessionForkError("side", "Only a side chat can be promoted");
  }
  if (!branch.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }

  // Read before createBranchedSession() repoints the instance to the copy.
  const name = nameFor(manager);
  const sourceSessionId = manager.getSessionId();
  // SAFETY: SessionManager entries use the same persisted SessionEntry wire shape as Reader.
  const sourceEntries = manager.getEntries() as unknown as SessionEntry[];
  const copyMetadata = readSessionBranchCopyMetadata(sourceSessionId, manager.getHeader(), sourceEntries);
  let path: string | undefined;
  try {
    path = manager.createBranchedSession(leafId);
    createdPath = path;
  } catch (error) {
    removeCreatedSessionFile(manager.getSessionFile(), sourcePath);
    throw error;
  }
  try {
    // SessionManager intentionally creates a fresh header for a branch. Keep
    // the cache lineage and source-wide runtime policies while leaving the new
    // runtime/session identity intact.
    syncSessionBranchCopyMetadata(manager, copyMetadata);
    // Appended to the copy's file; a shell-only copy keeps it in memory until
    // it is written below.
    if (name) manager.appendSessionInfo(name);
    if (path && !existsSync(path)) {
      // pi writes the copy only once it has a user or assistant message; a
      // shell-only branch (pi-web keeps those sessions) is written here.
      writeUnflushedSession(manager, path);
    }
    if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
    rewriteCopiedUsageFile(path, sourceSessionId);
    return { sessionId: manager.getSessionId(), path, name, sourceSessionId };
  } catch (error) {
    removeCreatedSessionFile(createdPath, sourcePath);
    throw error;
  }
}
