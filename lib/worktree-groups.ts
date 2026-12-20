import type { SessionInfo } from "./types";
import { isHiddenRelation } from "./session-family";
import type { WorktreeAssociationRelation } from "./worktree-associations";

// Client-safe project identity for sessions that predate the server-set
// `projectKey`. This module is rendered by SessionSidebar in the browser and
// must not import `node:*`; the server value stays authoritative.
// ponytail: separator/trailing-slash normalization only. Add dot-segment
// resolution here if a Windows client ever needs it client-side.
function clientPathIdentity(value: string): string {
  if (!value) return value;
  const slashed = value.replace(/\\/g, "/");
  if (slashed === "/" || /^[a-z]:\/$/i.test(slashed)) return slashed;
  return slashed.replace(/\/+$/, "") || "/";
}

/** A linked checkout as reported by `git worktree list`. */
export interface LinkedWorktree {
  path: string;
  branch: string | null;
  associations?: Array<{ id: string; relations: WorktreeAssociationRelation[] }>;
}

export interface WorktreeGroupInventory {
  projectKey: string;
  deviceId?: string;
  /** True only when the server returned a trusted association projection. */
  associationsAvailable: boolean;
  /** The actual main checkout from the same Git inventory response. */
  mainPath?: string;
  mainBranch?: string;
  worktrees: readonly LinkedWorktree[];
}

export type WorktreeSessionGroupKind = "project" | "main" | "worktree";

export interface WorktreeSessionGroup {
  key: string;
  kind: WorktreeSessionGroupKind;
  label: string;
  path: string;
  branch?: string;
  items: SessionInfo[];
  associations?: Map<string, WorktreeAssociationRelation[]>;
}

function sessionProjectIdentity(session: SessionInfo): string {
  return session.projectKey ?? clientPathIdentity(session.projectRoot ?? session.cwd);
}

function sessionCheckoutPath(session: SessionInfo): string {
  return session.worktreePath ?? session.cwd;
}

function sameClientPath(left: string, right: string): boolean {
  const a = clientPathIdentity(left);
  const b = clientPathIdentity(right);
  return a === b || (/^[a-z]:\//i.test(a) && /^[a-z]:\//i.test(b) && a.toLowerCase() === b.toLowerCase());
}

function clientPathInside(root: string, candidate: string): boolean {
  const normalizedRoot = clientPathIdentity(root);
  const normalizedCandidate = clientPathIdentity(candidate);
  if (sameClientPath(normalizedRoot, normalizedCandidate)) return true;
  const caseInsensitive = /^[a-z]:\//i.test(normalizedRoot) && /^[a-z]:\//i.test(normalizedCandidate);
  const comparableRoot = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  const comparableCandidate = caseInsensitive ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  return comparableCandidate.startsWith(comparableRoot.endsWith("/") ? comparableRoot : `${comparableRoot}/`);
}

function sessionPathCandidates(session: SessionInfo): string[] {
  return [session.cwd, session.worktreePath].filter((path): path is string => typeof path === "string" && path.length > 0);
}

function sessionTouchesLinkedWorktree(session: SessionInfo, worktrees: readonly LinkedWorktree[]): boolean {
  return worktrees.some((worktree) => sessionPathCandidates(session).some((path) => clientPathInside(worktree.path, path)));
}

function scopePrefix(projectKey: string, deviceId?: string): string {
  return `${deviceId ? `${deviceId}:` : ""}worktree:${projectKey}:`;
}

export function worktreeGroupKey(projectKey: string, path: string, deviceId?: string): string {
  return `${scopePrefix(projectKey, deviceId)}${clientPathIdentity(path)}`;
}

export function shortWorktreeLabel(value: string): string {
  const normalized = value.replace(/\\/g, "/");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || value;
}

function identityFor(session: SessionInfo, kind: WorktreeSessionGroupKind, deviceId?: string): string {
  const project = sessionProjectIdentity(session);
  if (kind === "worktree") return worktreeGroupKey(project, sessionCheckoutPath(session), deviceId);
  const prefix = deviceId ? `${deviceId}:` : "";
  if (kind === "main") return `${prefix}main:${project}`;
  return `${prefix}project:${project}:${clientPathIdentity(session.cwd)}`;
}

/**
 * Add rows for linked worktrees that have no sessions yet, so a session can be
 * started there. A checkout already represented by a session group (same path,
 * or the same branch within the project and device) is not repeated.
 */
export function addEmptyWorktreeGroups(
  groups: WorktreeSessionGroup[],
  worktrees: readonly LinkedWorktree[],
  projectKey: string,
  deviceId?: string,
): WorktreeSessionGroup[] {
  const prefix = scopePrefix(projectKey, deviceId);
  for (const worktree of worktrees) {
    const key = worktreeGroupKey(projectKey, worktree.path, deviceId);
    const represented = groups.some((group) => group.key === key
      || (worktree.branch !== null && group.kind === "worktree" && group.branch === worktree.branch && group.key.startsWith(prefix)));
    if (represented) continue;
    groups.push({
      key,
      kind: "worktree",
      label: worktree.branch ?? worktree.path,
      path: worktree.path,
      ...(worktree.branch ? { branch: worktree.branch } : {}),
      items: [],
    });
  }
  return groups;
}

/**
 * Group only the sessions supplied by the caller. Each checkout keeps its own
 * group; project and device stay part of the key.
 */
export function groupSessionsByWorktree<T>(
  items: readonly T[],
  sessionOf: (item: T) => SessionInfo,
  deviceOf?: (item: T) => string,
  inventory?: WorktreeGroupInventory,
): WorktreeSessionGroup[] {
  const groups = new Map<string, WorktreeSessionGroup>();
  const groupIds = new Map<string, Set<string>>();
  const addSession = (group: WorktreeSessionGroup, session: SessionInfo) => {
    const ids = groupIds.get(group.key) ?? new Set<string>();
    if (!ids.has(session.id)) { ids.add(session.id); group.items.push(session); }
    groupIds.set(group.key, ids);
  };
  const associationsAvailable = inventory?.associationsAvailable === true;
  const memberships = new Map<string, Array<{ worktree: LinkedWorktree; relations: WorktreeAssociationRelation[] }>>();
  if (associationsAvailable) {
    for (const worktree of inventory?.worktrees ?? []) {
      for (const association of worktree.associations ?? []) {
        const entries = memberships.get(association.id) ?? [];
        entries.push({ worktree, relations: association.relations });
        memberships.set(association.id, entries);
      }
    }
  }
  const sessions = new Map(associationsAvailable && inventory ? items.map((item) => [
    JSON.stringify([deviceOf?.(item) ?? "", sessionProjectIdentity(sessionOf(item)), sessionOf(item).id]),
    sessionOf(item),
  ]) : []);

  for (const item of items) {
    const session = sessionOf(item);
    const device = deviceOf?.(item);
    const inScope = inventory && sessionProjectIdentity(session) === inventory.projectKey
      && (!deviceOf || (inventory.deviceId !== undefined && device === inventory.deviceId));
    const trustedInScope = associationsAvailable && Boolean(inScope);
    let owner = session;
    const visited = new Set<string>();
    while (isHiddenRelation(owner.relation) && !visited.has(owner.id)) {
      visited.add(owner.id);
      const parent = sessions.get(JSON.stringify([device ?? "", sessionProjectIdentity(session), owner.relation.parentSessionId]));
      if (!parent) break;
      owner = parent;
    }
    const matches = trustedInScope ? memberships.get(owner.id) : undefined;
    if (matches?.length) {
      for (const { worktree, relations } of matches) {
        const key = worktreeGroupKey(inventory!.projectKey, worktree.path, device);
        let group = groups.get(key);
        if (!group) {
          group = { key, kind: "worktree", label: worktree.branch ?? worktree.path, path: worktree.path,
            ...(worktree.branch ? { branch: worktree.branch } : {}), items: [], associations: new Map() };
          groups.set(key, group);
        }
        addSession(group, session);
        if (owner.id === session.id) {
          group.associations ??= new Map();
          group.associations.set(session.id, relations);
        }
      }
      continue;
    }
    const branch = session.worktreeBranch ?? session.branch ?? undefined;
    const unverifiedCheckout = trustedInScope && sessionTouchesLinkedWorktree(session, inventory!.worktrees);
    const kind: WorktreeSessionGroupKind = trustedInScope
      ? unverifiedCheckout ? "project" : session.isGit === true ? "main" : "project"
      : session.isGit === true
        ? session.isWorktree === true ? "worktree" : "main"
        : "project";
    const key = identityFor(session, kind, device);
    const mainPath = trustedInScope ? inventory!.mainPath ?? session.projectRoot ?? session.cwd : undefined;
    const groupBranch = kind === "main"
      ? trustedInScope ? inventory!.mainBranch : session.isWorktree === true ? undefined : branch
      : branch;
    const groupPath = kind === "main" ? mainPath ?? sessionCheckoutPath(session) : kind === "project" ? session.cwd : sessionCheckoutPath(session);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        kind,
        label: kind === "main" ? (groupBranch ?? "main") : kind === "worktree" ? (groupBranch ?? sessionCheckoutPath(session)) : session.cwd,
        path: groupPath,
        ...(groupBranch ? { branch: groupBranch } : {}),
        items: [],
      };
      groups.set(key, group);
    } else if (kind === "main" && groupBranch && !group.branch) {
      // A removed-worktree row can precede the ordinary main row; keep main metadata stable.
      group.branch = groupBranch;
      group.label = groupBranch;
    }
    addSession(group, session);
  }

  const result = [...groups.values()];
  if (inventory) addEmptyWorktreeGroups(result, inventory.worktrees, inventory.projectKey, inventory.deviceId);
  return sortWorktreeSessionGroups(result);
}

export function sortWorktreeSessionGroups(groups: WorktreeSessionGroup[]): WorktreeSessionGroup[] {
  const rank: Record<WorktreeSessionGroupKind, number> = { main: 0, project: 1, worktree: 2 };
  return [...groups].sort((left, right) => {
    const contentDelta = Number(right.items.length > 0) - Number(left.items.length > 0);
    if (contentDelta !== 0) return contentDelta;
    const rankDelta = rank[left.kind] - rank[right.kind];
    if (rankDelta !== 0) return rankDelta;
    return left.label.localeCompare(right.label, undefined, { numeric: true, sensitivity: "base" });
  });
}
