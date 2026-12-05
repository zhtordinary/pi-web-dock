import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import type { SessionEntry, SessionInfo } from "./types";

export const WORKTREE_BINDING_CUSTOM_TYPE = "pi-web:worktree-binding";
export const WORKTREE_CREATION_CUSTOM_TYPE = "pi-web:worktree-creation";

export type WorktreeBindingAction = "bind" | "release";
export type WorktreeBindingRelation = "creator" | "task-root";

export interface WorktreeBindingDraft {
  projectRoot: string;
  worktreePath: string;
  relation: WorktreeBindingRelation;
}

export interface WorktreeBindingData {
  version: 1;
  action: WorktreeBindingAction;
  relation: WorktreeBindingRelation;
  projectRoot: string;
  worktreePath: string;
  worktreeIdentity?: { dev: number; ino: number };
}

export interface WorktreeBindingRecord {
  worktreePath: string;
  sessionId: string;
  relation: WorktreeBindingRelation;
  createdAt: string;
  sessionName?: string;
}

interface WorktreeBindingSessionManager {
  getEntries(): readonly unknown[];
  appendCustomEntry(customType: string, data: unknown): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeAbsolutePath(value: unknown): string | undefined {
  if (typeof value !== "string" || !isAbsolute(value)) return undefined;
  try { return normalize(realpathSync.native(value)); } catch { return normalize(value); }
}

function parseBinding(value: unknown): WorktreeBindingData | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  if (value.action !== "bind" && value.action !== "release") return undefined;
  if (value.relation !== "creator" && value.relation !== "task-root") return undefined;
  const projectRoot = normalizeAbsolutePath(value.projectRoot);
  const worktreePath = normalizeAbsolutePath(value.worktreePath);
  if (!projectRoot || !worktreePath) return undefined;
  let worktreeIdentity: WorktreeBindingData["worktreeIdentity"];
  if (value.worktreeIdentity !== undefined) {
    if (!isRecord(value.worktreeIdentity) || !Number.isSafeInteger(value.worktreeIdentity.dev)
      || !Number.isSafeInteger(value.worktreeIdentity.ino) || (value.worktreeIdentity.dev as number) < 0
      || (value.worktreeIdentity.ino as number) <= 0) return undefined;
    worktreeIdentity = { dev: value.worktreeIdentity.dev as number, ino: value.worktreeIdentity.ino as number };
  }
  return {
    version: 1,
    action: value.action,
    relation: value.relation,
    projectRoot,
    worktreePath,
    ...(worktreeIdentity ? { worktreeIdentity } : {}),
  };
}

function bindingKey(relation: WorktreeBindingRelation, worktreePath: string): string {
  return `${relation}:${normalize(worktreePath)}`;
}

function isActiveBinding(
  entries: readonly unknown[],
  binding: WorktreeBindingData,
): boolean {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!isRecord(entry) || entry.type !== "custom" || entry.customType !== WORKTREE_BINDING_CUSTOM_TYPE) continue;
    const candidate = parseBinding(entry.data);
    if (!candidate || candidate.projectRoot !== binding.projectRoot
      || candidate.relation !== binding.relation || candidate.worktreePath !== binding.worktreePath) continue;
    if (candidate.action !== "bind") return false;
    return !binding.worktreeIdentity || (candidate.worktreeIdentity?.dev === binding.worktreeIdentity.dev
      && candidate.worktreeIdentity?.ino === binding.worktreeIdentity.ino);
  }
  return false;
}

/**
 * Append one idempotent, structured worktree/session binding to a native
 * session transcript. The session id is implicit in the transcript owner.
 */
export function appendWorktreeBinding(
  manager: WorktreeBindingSessionManager,
  input: Omit<WorktreeBindingData, "version" | "action"> & { action?: WorktreeBindingAction },
): boolean {
  const data: WorktreeBindingData = {
    version: 1,
    action: input.action ?? "bind",
    relation: input.relation,
    projectRoot: normalize(input.projectRoot),
    worktreePath: normalize(input.worktreePath),
    ...(input.worktreeIdentity ? { worktreeIdentity: input.worktreeIdentity } : {}),
  };
  if (!isAbsolute(data.projectRoot) || !isAbsolute(data.worktreePath)) {
    throw new Error("Worktree binding paths must be absolute");
  }
  if (!parseBinding(data)) throw new Error("Invalid worktree binding identity");
  if (data.action === "bind" && isActiveBinding(manager.getEntries(), data)) return false;
  manager.appendCustomEntry(WORKTREE_BINDING_CUSTOM_TYPE, data);
  return true;
}

/** A null path set retains bounded candidates for projection against later worktree lists. */
export function createWorktreeBindingCollector(
  session: Pick<SessionInfo, "id" | "name">,
  projectRoot: string,
  worktreePaths: readonly string[] | null,
) {
  const normalizedProjectRoot = normalizeAbsolutePath(projectRoot);
  const registeredPaths = worktreePaths && new Set(
    worktreePaths.map(normalizeAbsolutePath).filter((path): path is string => Boolean(path)),
  );
  const active = new Map<string, { binding: WorktreeBindingData; createdAt: string }>();
  const pending = new Map<string, string>();
  let uncertain = false;
  function evidence(paths?: readonly string[]): { records: WorktreeBindingRecord[]; uncertain: boolean } {
    const selected = paths ? new Set(paths.map(normalize)) : registeredPaths;
    const records: WorktreeBindingRecord[] = [];
    let identityUnknown = false;
    for (const { binding, createdAt } of active.values()) {
      if (selected && !selected.has(binding.worktreePath)) continue;
      if (binding.worktreeIdentity) {
        try {
          const stat = lstatSync(binding.worktreePath);
          if (!stat.isDirectory() || stat.isSymbolicLink() || stat.dev !== binding.worktreeIdentity.dev || stat.ino !== binding.worktreeIdentity.ino) continue;
        } catch { identityUnknown = true; continue; }
      }
      records.push({ worktreePath: binding.worktreePath, sessionId: session.id, relation: binding.relation, createdAt,
        ...(session.name ? { sessionName: session.name } : {}) });
    }
    return { records, uncertain: uncertain || identityUnknown || [...pending.values()].some((path) => !selected || selected.has(path)) };
  }
  return {
    add(entry: SessionEntry) {
      if (entry.type !== "custom") return;
      if (entry.customType === WORKTREE_CREATION_CUSTOM_TYPE) {
        if (!isRecord(entry.data)) { uncertain = true; return; }
        const data = entry.data;
        const root = normalizeAbsolutePath(data.projectRoot);
        if (root && root !== normalizedProjectRoot) return;
        const path = normalizeAbsolutePath(data.worktreePath);
        if (data.version !== 1 || !root || !path || typeof data.operationId !== "string" || !data.operationId
          || (data.action !== "begin" && data.action !== "settled")) { uncertain = true; return; }
        if (data.action === "begin") {
          if (pending.has(data.operationId) || pending.size >= 4096) { uncertain = true; return; }
          pending.set(data.operationId, path);
        } else if (pending.get(data.operationId) === path) pending.delete(data.operationId);
        else uncertain = true;
        return;
      }
      if (entry.customType !== WORKTREE_BINDING_CUSTOM_TYPE) return;
      const binding = parseBinding(entry.data);
      if (!binding) {
        const root = isRecord(entry.data) ? normalizeAbsolutePath(entry.data.projectRoot) : undefined;
        if (!root || root === normalizedProjectRoot) uncertain = true;
        return;
      }
      if (binding.projectRoot !== normalizedProjectRoot || (registeredPaths && !registeredPaths.has(binding.worktreePath))) return;
      const key = bindingKey(binding.relation, binding.worktreePath);
      if (binding.action === "release") active.delete(key);
      else {
        if (!registeredPaths && !active.has(key) && active.size >= 4096) throw new Error("Too many worktree binding candidates");
        active.set(key, { binding, createdAt: entry.timestamp });
      }
    },
    evidence,
    uncertain: (): boolean => evidence().uncertain,
    records: (): WorktreeBindingRecord[] => evidence().records,
  };
}

export function findWorktreeBindingEvidence(
  entries: readonly SessionEntry[],
  session: Pick<SessionInfo, "id" | "name">,
  projectRoot: string,
  worktreePaths: readonly string[],
): { records: WorktreeBindingRecord[]; uncertain: boolean } {
  const collector = createWorktreeBindingCollector(session, projectRoot, worktreePaths);
  for (const entry of entries) collector.add(entry);
  return collector.evidence();
}

export function findWorktreeBindingRecords(
  entries: readonly SessionEntry[],
  session: Pick<SessionInfo, "id" | "name">,
  projectRoot: string,
  worktreePaths: readonly string[],
): WorktreeBindingRecord[] {
  return findWorktreeBindingEvidence(entries, session, projectRoot, worktreePaths).records;
}
