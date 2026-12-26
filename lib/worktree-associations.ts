import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { projectIdentityKey } from "./project-identity";
import { getPiSessionRoots } from "./session-archive";
import { isHiddenRelation } from "./session-family";
import { bindingMatchesWorktreeIdentity, isLegacyWorktreeIdentity, type WorktreeAssociationState, type WorktreeBindingData } from "./worktree-bindings";
import type { SessionStorageCategory } from "./session-category-state";
import type { SessionInfo } from "./types";

export type WorktreeAssociationRelation = "cwd" | "creator" | "task-root" | "child-cwd" | "child-creator" | "child-task-root";
type WorktreeAssociationSource = "cwd" | "structured";
type WorktreeAssociationStatus = "running" | "retrying" | "waiting_user" | "idle" | "completed" | "failed" | "aborted" | "archived";

export interface WorktreeSessionAssociation {
  id: string;
  title: string;
  session: SessionInfo;
  relations: WorktreeAssociationRelation[];
  sources: WorktreeAssociationSource[];
  status: WorktreeAssociationStatus;
  archived: boolean;
  /** Effective storage visibility on the owning device; archived rows are never hidden. */
  hidden?: boolean;
  favorite?: boolean;
  category?: SessionStorageCategory;
  execution?: unknown;
}

export interface UnverifiedWorktreeBinding {
  worktreePath: string;
  sessionId: string;
  relation: "creator" | "task-root";
  reason: "identity_unavailable";
}

export interface WorktreeAssociationRuntime {
  status: WorktreeAssociationStatus;
  execution?: unknown;
}

export interface WorktreeAssociationWorktree {
  path: string;
  associatedSessions?: WorktreeSessionAssociation[];
}

function pathKey(value: string): string {
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isPathInside(root: string, candidate: string): boolean {
  if (!root || !candidate) return false;
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function isDeletedSessionPath(path: string): boolean {
  return isPathInside(getPiSessionRoots().deletedSessionsDir, path);
}

function worktreeForCwd(worktrees: readonly WorktreeAssociationWorktree[], cwd: string | undefined): WorktreeAssociationWorktree | undefined {
  if (!cwd) return undefined;
  let match: WorktreeAssociationWorktree | undefined;
  for (const worktree of worktrees) {
    if (isPathInside(worktree.path, cwd) && (!match || worktree.path.length > match.path.length)) match = worktree;
  }
  return match;
}

function sessionTitle(session: SessionInfo): string {
  return session.name?.trim() || session.firstMessage?.trim().split("\n")[0]?.slice(0, 100) || session.id;
}

function addUnique<T>(items: T[], item: T): void {
  if (!items.includes(item)) items.push(item);
}

function bindingRecordsFor(
  state: WorktreeAssociationState | undefined,
  projectKey: string,
  registered: ReadonlyMap<string, string>,
  sessionId: string,
  onUnverifiedBinding?: (binding: UnverifiedWorktreeBinding) => void,
): Array<{ path: string; relation: "creator" | "task-root" }> {
  if (!state) return [];
  const records: Array<{ path: string; relation: "creator" | "task-root" }> = [];
  for (const item of state.bindings) {
    const binding: WorktreeBindingData = item.data;
    if (projectIdentityKey(binding.projectRoot) !== projectKey) continue;
    const path = registered.get(pathKey(binding.worktreePath));
    if (path && isLegacyWorktreeIdentity(binding.worktreeIdentity)) {
      onUnverifiedBinding?.({ worktreePath: path, sessionId, relation: binding.relation, reason: "identity_unavailable" });
      continue;
    }
    // Git registration plus inode identity survives macOS volume remounts that reassign st_dev.
    if (!path || !bindingMatchesWorktreeIdentity(binding, path, { allowRemountedDevice: true })) continue;
    records.push({ path, relation: binding.relation });
  }
  return records;
}

function addAssociation(
  target: Map<string, WorktreeSessionAssociation>,
  owner: SessionInfo,
  relation: WorktreeAssociationRelation,
  source: WorktreeAssociationSource,
  observed: WorktreeAssociationRuntime | undefined,
  favoriteSessionIds: ReadonlySet<string>,
  categoryBySessionId: ReadonlyMap<string, SessionStorageCategory>,
  archived: boolean,
): void {
  const existing = target.get(owner.id);
  if (existing) {
    addUnique(existing.relations, relation);
    addUnique(existing.sources, source);
    existing.archived ||= archived;
    if (existing.archived) existing.status = "archived";
    return;
  }
  target.set(owner.id, {
    id: owner.id,
    title: sessionTitle(owner),
    session: owner,
    relations: [relation],
    sources: [source],
    status: archived ? "archived" : observed?.status ?? "completed",
    archived,
    ...(favoriteSessionIds.has(owner.id) ? { favorite: true } : {}),
    ...(categoryBySessionId.has(owner.id) ? { category: categoryBySessionId.get(owner.id) } : {}),
    ...(observed?.execution !== undefined ? { execution: observed.execution } : {}),
  });
}

type RegisteredSession = { session: SessionInfo; projectKey: string; state?: WorktreeAssociationState; keys: string[] };

/** In-memory reverse lookup over the existing session catalogue; never a second persistent index. */
export class WorktreeAssociationRegistry {
  private readonly sessions = new Map<string, RegisteredSession>();
  private readonly paths = new Map<string, Set<string>>();
  private readonly unverifiedPaths = new Map<string, Set<string>>();

  upsert(session: SessionInfo, state?: WorktreeAssociationState): void {
    this.remove(session.id);
    if (isDeletedSessionPath(session.path)) return;
    const keys = new Set<string>();
    if (session.cwd) {
      let path = resolve(session.cwd);
      while (true) {
        keys.add(pathKey(path));
        const parent = dirname(path);
        if (parent === path) break;
        path = parent;
      }
    }
    for (const binding of state?.bindings ?? []) {
      const key = pathKey(binding.data.worktreePath);
      keys.add(key);
      if (isLegacyWorktreeIdentity(binding.data.worktreeIdentity)) {
        let ids = this.unverifiedPaths.get(key);
        if (!ids) this.unverifiedPaths.set(key, ids = new Set());
        ids.add(session.id);
      }
    }
    for (const key of keys) {
      let ids = this.paths.get(key);
      if (!ids) this.paths.set(key, ids = new Set());
      ids.add(session.id);
    }
    this.sessions.set(session.id, { session, projectKey: projectIdentityKey(session.projectRoot ?? session.cwd), state, keys: [...keys] });
  }

  remove(id: string): void {
    const previous = this.sessions.get(id);
    if (!previous) return;
    for (const key of previous.keys) {
      const ids = this.paths.get(key);
      ids?.delete(id);
      if (!ids?.size) this.paths.delete(key);
      const unverified = this.unverifiedPaths.get(key);
      unverified?.delete(id);
      if (!unverified?.size) this.unverifiedPaths.delete(key);
    }
    this.sessions.delete(id);
  }

  lookup(input: {
    projectRoot: string;
    worktrees: readonly WorktreeAssociationWorktree[];
    unverifiedWorktrees?: readonly WorktreeAssociationWorktree[];
    favoriteSessionIds?: ReadonlySet<string>;
    categoryBySessionId?: ReadonlyMap<string, SessionStorageCategory>;
    runtime?: (id: string) => WorktreeAssociationRuntime | undefined;
    isCurrent?: (session: SessionInfo) => boolean;
    onUnverifiedBinding?: (binding: UnverifiedWorktreeBinding) => void;
  }): Record<string, WorktreeSessionAssociation[]> {
    const favoriteSessionIds = input.favoriteSessionIds ?? new Set<string>();
    const categoryBySessionId = input.categoryBySessionId ?? new Map<string, SessionStorageCategory>();
    const projectKey = projectIdentityKey(input.projectRoot);
    const registered = new Map([...input.worktrees, ...(input.unverifiedWorktrees ?? [])].map((worktree) => [pathKey(worktree.path), worktree.path]));
    const candidates = new Set<string>();
    for (const worktree of input.worktrees) for (const id of this.paths.get(pathKey(worktree.path)) ?? []) candidates.add(id);
    for (const worktree of input.unverifiedWorktrees ?? []) for (const id of this.unverifiedPaths.get(pathKey(worktree.path)) ?? []) candidates.add(id);
    const result = new Map(input.worktrees.map((worktree) => [worktree.path, new Map<string, WorktreeSessionAssociation>()]));
    const current = (item: RegisteredSession) => item.projectKey === projectKey
      && (input.isCurrent?.(item.session) ?? true);
    for (const id of candidates) {
      const item = this.sessions.get(id);
      if (!item || !current(item)) continue;
      const session = item.session;
      let owner = session;
      const visited = new Set<string>();
      while (isHiddenRelation(owner.relation)) {
        if (visited.has(owner.id)) break;
        visited.add(owner.id);
        const parent = this.sessions.get(owner.relation.parentSessionId);
        if (!parent || !current(parent)) break;
        owner = parent.session;
      }
      if (isHiddenRelation(owner.relation)) continue;
      const add = (path: string, relation: WorktreeAssociationRelation, source: WorktreeAssociationSource) => {
        const bucket = result.get(path);
        if (bucket) addAssociation(bucket, owner, relation, source, input.runtime?.(owner.id), favoriteSessionIds, categoryBySessionId, owner.archived === true);
      };
      const worktree = worktreeForCwd(input.worktrees, session.cwd);
      if (worktree) add(worktree.path, owner.id === session.id ? "cwd" : "child-cwd", "cwd");
      for (const binding of bindingRecordsFor(item.state, projectKey, registered, session.id, input.onUnverifiedBinding)) {
        add(binding.path, owner.id === session.id ? binding.relation : `child-${binding.relation}`, "structured");
      }
    }
    return Object.fromEntries(input.worktrees.map((worktree) => [
      worktree.path,
      [...(result.get(worktree.path)?.values() ?? [])].sort((left, right) => left.title.localeCompare(right.title) || left.id.localeCompare(right.id)),
    ]));
  }
}
