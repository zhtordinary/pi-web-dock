import { lstatSync, realpathSync, type BigIntStats } from "node:fs";
import { isAbsolute, normalize } from "node:path";
import type { SessionInfo } from "./types";

export const WORKTREE_BINDING_CUSTOM_TYPE = "pi-web:worktree-binding";
export const WORKTREE_CREATION_CUSTOM_TYPE = "pi-web:worktree-creation";

export type WorktreeBindingAction = "bind" | "release";
export type WorktreeBindingRelation = "creator" | "task-root";

export interface WorktreeFileIdentity {
  dev: number | string;
  ino: number | string;
  birthtimeMs?: number;
}

export interface WorktreeBindingDraft {
  projectRoot: string;
  worktreePath: string;
  relation: WorktreeBindingRelation;
  worktreeIdentity?: WorktreeFileIdentity;
}

export interface WorktreeBindingData {
  version: 1;
  action: WorktreeBindingAction;
  relation: WorktreeBindingRelation;
  projectRoot: string;
  worktreePath: string;
  worktreeIdentity?: WorktreeFileIdentity;
}

export interface WorktreeBindingRecord {
  worktreePath: string;
  sessionId: string;
  relation: WorktreeBindingRelation;
  createdAt: string;
  sessionName?: string;
}

export interface WorktreeCreationRecord {
  worktreePath: string;
  sessionId: string;
  operationId: string;
  createdAt: string;
  sessionName?: string;
}

export interface WorktreeAssociationState {
  /** Scanner-local fold format. It is nested in the v2 session index entry. */
  version: 1;
  bindings: Array<{ data: WorktreeBindingData; createdAt: string }>;
  creations: Array<{ worktreePath: string; operationId: string; createdAt: string }>;
  pendingCreations: Array<{ worktreePath: string; operationId: string; createdAt: string }>;
  uncertain: boolean;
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

const ZERO = BigInt(0);
const ONE = BigInt(1);
const MAX_FILE_ID = BigInt("18446744073709551615");
const MAX_SAFE_FILE_ID = BigInt(Number.MAX_SAFE_INTEGER);

function validFileId(value: unknown, minimum: bigint): value is number | string {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= Number(minimum);
  return typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value)
    && BigInt(value) >= minimum && BigInt(value) <= MAX_FILE_ID;
}

function validIdentity(value: unknown): value is WorktreeFileIdentity {
  return isRecord(value) && validFileId(value.dev, ZERO) && validFileId(value.ino, ONE);
}

export function isLegacyWorktreeIdentity(value: unknown): value is WorktreeFileIdentity {
  return isRecord(value) && validFileId(value.dev, ZERO) && (value.ino === 0 || value.ino === "0")
    && typeof value.birthtimeMs === "number" && Number.isFinite(value.birthtimeMs) && value.birthtimeMs > 0;
}

export function worktreeFileIdentity(stat: Pick<BigIntStats, "dev" | "ino">): WorktreeFileIdentity | undefined {
  if (stat.dev < ZERO || stat.dev > MAX_FILE_ID || stat.ino <= ZERO || stat.ino > MAX_FILE_ID) return undefined;
  const serialize = (value: bigint) => value <= MAX_SAFE_FILE_ID ? Number(value) : value.toString();
  return { dev: serialize(stat.dev), ino: serialize(stat.ino) };
}

export function sameWorktreeFileIdentity(stat: Pick<BigIntStats, "dev" | "ino">, identity: WorktreeFileIdentity, options: { allowRemountedDevice?: boolean } = {}): boolean {
  return validIdentity(identity) && worktreeFileIdentity(stat) !== undefined
    && (options.allowRemountedDevice === true || stat.dev === BigInt(identity.dev))
    && stat.ino === BigInt(identity.ino);
}

export function parseWorktreeBindingData(value: unknown): WorktreeBindingData | undefined {
  if (!isRecord(value) || value.version !== 1) return undefined;
  if (value.action !== "bind" && value.action !== "release") return undefined;
  if (value.relation !== "creator" && value.relation !== "task-root") return undefined;
  const projectRoot = normalizeAbsolutePath(value.projectRoot);
  const worktreePath = normalizeAbsolutePath(value.worktreePath);
  if (!projectRoot || !worktreePath) return undefined;
  let worktreeIdentity: WorktreeBindingData["worktreeIdentity"];
  if (value.worktreeIdentity !== undefined) {
    if (!validIdentity(value.worktreeIdentity) && !isLegacyWorktreeIdentity(value.worktreeIdentity)) return undefined;
    worktreeIdentity = {
      dev: value.worktreeIdentity.dev,
      ino: value.worktreeIdentity.ino,
      ...(isLegacyWorktreeIdentity(value.worktreeIdentity) ? { birthtimeMs: value.worktreeIdentity.birthtimeMs } : {}),
    };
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

function normalizeCreation(value: unknown): { worktreePath: string; operationId: string } | undefined {
  if (!isRecord(value) || value.version !== 1 || typeof value.operationId !== "string" || !value.operationId.trim()) return undefined;
  if (value.action !== "begin" && value.action !== "settled") return undefined;
  const worktreePath = normalizeAbsolutePath(value.worktreePath);
  if (!worktreePath) return undefined;
  return { worktreePath, operationId: value.operationId };
}

function cloneAssociationState(state?: WorktreeAssociationState): WorktreeAssociationState {
  if (!state) return { version: 1, bindings: [], creations: [], pendingCreations: [], uncertain: false };
  return {
    version: 1,
    bindings: state.bindings.map((item) => ({ data: { ...item.data, ...(item.data.worktreeIdentity ? { worktreeIdentity: { ...item.data.worktreeIdentity } } : {}) }, createdAt: item.createdAt })),
    creations: state.creations.map((item) => ({ ...item })),
    pendingCreations: state.pendingCreations.map((item) => ({ ...item })),
    uncertain: state.uncertain,
  };
}

/**
 * Fold only forward, structured worktree events. The collector is deliberately
 * independent of Git history: a missing or replaced session file removes its
 * fold from the scanner index on the next inventory pass.
 */
export function createWorktreeAssociationCollector(
  session: Pick<SessionInfo, "id" | "name">,
  projectRoot?: string,
  initial?: WorktreeAssociationState,
) {
  const normalizedProjectRoot = projectRoot ? normalizeAbsolutePath(projectRoot) : undefined;
  const state = cloneAssociationState(initial);
  const active = new Map<string, { data: WorktreeBindingData; createdAt: string }>();
  for (const item of state.bindings) active.set(bindingKey(item.data.relation, item.data.worktreePath), item);
  const creations = new Map<string, { worktreePath: string; operationId: string; createdAt: string }>();
  for (const item of state.creations) creations.set(item.operationId, item);
  const pending = new Map<string, { worktreePath: string; operationId: string; createdAt: string }>();
  for (const item of state.pendingCreations) pending.set(item.operationId, item);
  let uncertain = state.uncertain;

  const matchesProject = (path: string): boolean => !normalizedProjectRoot || path === normalizedProjectRoot;
  const evidence = (paths?: readonly string[]) => {
    const selected = paths ? new Set(paths.map((path) => normalize(path))) : undefined;
    const records: WorktreeBindingRecord[] = [];
    const creationRecords: WorktreeCreationRecord[] = [];
    let identityUnknown = false;
    for (const { data, createdAt } of active.values()) {
      if (selected && !selected.has(data.worktreePath)) continue;
      if (!data.worktreeIdentity) continue;
      if (isLegacyWorktreeIdentity(data.worktreeIdentity)) { identityUnknown = true; continue; }
      try {
        const stat = lstatSync(data.worktreePath, { bigint: true });
        if (!stat.isDirectory() || stat.isSymbolicLink() || !sameWorktreeFileIdentity(stat, data.worktreeIdentity)) continue;
      } catch { identityUnknown = true; continue; }
      records.push({ worktreePath: data.worktreePath, sessionId: session.id, relation: data.relation, createdAt,
        ...(session.name ? { sessionName: session.name } : {}) });
    }
    for (const { worktreePath, operationId, createdAt } of creations.values()) {
      if (selected && !selected.has(worktreePath)) continue;
      creationRecords.push({ worktreePath, sessionId: session.id, operationId, createdAt,
        ...(session.name ? { sessionName: session.name } : {}) });
    }
    return { records, creationRecords, uncertain: uncertain || identityUnknown || pending.size > 0 };
  };

  return {
    add(entry: unknown) {
      if (!isRecord(entry) || entry.type !== "custom") return;
      if (entry.customType === WORKTREE_CREATION_CUSTOM_TYPE) {
        const creation = normalizeCreation(entry.data);
        const creationRoot = isRecord(entry.data) ? normalizeAbsolutePath(entry.data.projectRoot) : undefined;
        if (!creation || (normalizedProjectRoot !== undefined && creationRoot !== undefined && creationRoot !== normalizedProjectRoot)) {
          if (normalizedProjectRoot === undefined || creationRoot === normalizedProjectRoot) uncertain = true;
          return;
        }
        const createdAt = typeof entry.timestamp === "string" ? entry.timestamp : "";
        if (!createdAt) { uncertain = true; return; }
        if (isRecord(entry.data) && entry.data.action === "begin") {
          if (pending.has(creation.operationId) || pending.size >= 4096) { uncertain = true; return; }
          pending.set(creation.operationId, { ...creation, createdAt });
          return;
        }
        const begun = pending.get(creation.operationId);
        if (!begun || begun.worktreePath !== creation.worktreePath) { uncertain = true; return; }
        pending.delete(creation.operationId);
        creations.set(creation.operationId, begun);
        return;
      }
      if (entry.customType !== WORKTREE_BINDING_CUSTOM_TYPE) return;
      const binding = parseWorktreeBindingData(entry.data);
      if (!binding || !matchesProject(binding.projectRoot)) {
        if (normalizedProjectRoot === undefined || (isRecord(entry.data) && normalizeAbsolutePath(entry.data.projectRoot) === normalizedProjectRoot)) uncertain = true;
        return;
      }
      const key = bindingKey(binding.relation, binding.worktreePath);
      if (binding.action === "release") active.delete(key);
      else {
        if (!active.has(key) && active.size >= 4096) throw new Error("Too many worktree binding candidates");
        active.set(key, { data: binding, createdAt: typeof entry.timestamp === "string" ? entry.timestamp : "" });
      }
    },
    state(): WorktreeAssociationState {
      return {
        version: 1,
        bindings: [...active.values()],
        creations: [...creations.values()],
        pendingCreations: [...pending.values()],
        uncertain,
      };
    },
    evidence,
  };
}

function isActiveBinding(entries: readonly unknown[], binding: WorktreeBindingData): boolean {
  const collector = createWorktreeAssociationCollector({ id: "binding-check" }, binding.projectRoot);
  for (const entry of entries) collector.add(entry);
  return collector.evidence().records.some((record) => record.relation === binding.relation
    && normalize(record.worktreePath) === normalize(binding.worktreePath));
}

/** Append one idempotent, structured worktree/session binding to a native transcript. */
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
  if (!isAbsolute(data.projectRoot) || !isAbsolute(data.worktreePath)) throw new Error("Worktree binding paths must be absolute");
  if (!validIdentity(data.worktreeIdentity) || !parseWorktreeBindingData(data)) throw new Error("Invalid worktree binding identity");
  if (data.action === "bind" && isActiveBinding(manager.getEntries(), data)) return false;
  manager.appendCustomEntry(WORKTREE_BINDING_CUSTOM_TYPE, data);
  return true;
}

export function bindingMatchesWorktreeIdentity(
  data: Pick<WorktreeBindingData, "worktreeIdentity">,
  worktreePath: string,
  options: { allowRemountedDevice?: boolean } = {},
): boolean {
  if (!data.worktreeIdentity) return false;
  try {
    const stat = lstatSync(worktreePath, { bigint: true });
    return stat.isDirectory() && !stat.isSymbolicLink()
      && sameWorktreeFileIdentity(stat, data.worktreeIdentity, options);
  } catch { return false; }
}
