import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isAlive, startIdentity } from "../bin/session-wait-lock.cjs";
import { readArchiveReceiptStore, withArchiveReceiptStore } from "./reader-control-receipts";

declare global {
  var __piArchiveIntentInstance: string | undefined;
  var __piArchiveIntentListeners: Set<() => void> | undefined;
}
const instanceId = globalThis.__piArchiveIntentInstance ??= randomUUID();
const archiveIntentListeners = globalThis.__piArchiveIntentListeners ??= new Set<() => void>();

export function subscribeArchiveIntents(listener: () => void): () => void {
  archiveIntentListeners.add(listener);
  return () => { archiveIntentListeners.delete(listener); };
}

function notifyArchiveIntents(): void {
  for (const listener of [...archiveIntentListeners]) {
    try { listener(); } catch { /* observer failure must not affect persistence */ }
  }
}

import type { ArchiveIntentAction } from "./session-activity-types";

export type SessionMoveDestination = "archive" | "delete";
export type ArchiveIntentPhase = "waiting" | "moving" | "verifying" | "blocked" | "completed" | "cancelled";

export interface SessionMoveReparentChange {
  path: string;
  originalContent: string;
  nextContent: string;
}

export interface ArchiveIntentMember {
  id: string;
  sourcePath: string;
  targetPath: string;
  sourceSha256: string;
  targetSha256: string;
}

export interface ArchiveIntentManifest {
  sourcePath: string;
  targetPath: string;
  members: ArchiveIntentMember[];
  trees: Array<{ sourcePath: string; targetPath: string; sourceSha256: string; targetSha256: string }>;
  /** Old records omit this and are active-session → archived-session moves. */
  destination?: SessionMoveDestination;
  /** Direct children that stay in place while a deleted parent is moved. */
  reparentedChildren?: SessionMoveReparentChange[];
}

export interface ArchiveInitialRuntime {
  sessionId: string;
  location: "local" | "sibling";
  runtimeGeneration: string;
}

export interface ArchiveBackgroundWork {
  sessionId: string;
  location: "local" | "sibling";
  runtimeGeneration: string;
  workId: string;
  kind: "title" | "recap" | "edit" | "suggester" | "seeder";
  startedAt?: string;
}

export interface ArchiveIntent {
  version: 1;
  operationId: string;
  deviceId: string;
  sessionId: string;
  destination: SessionMoveDestination;
  /** The delete admission may own the first transcript write during shutdown. */
  allowReaderOwnedRecentWrite?: boolean;
  phase: ArchiveIntentPhase;
  revision: number;
  owner: { pid: number; startToken: string; instanceId: string };
  initialRuntimes: ArchiveInitialRuntime[];
  createdAt: string;
  updatedAt: string;
  reason?: string;
  backgroundWork?: ArchiveBackgroundWork;
  manifest?: ArchiveIntentManifest;
  manualReviews?: Array<{ at: string; reason: string; initialRuntimes: ArchiveInitialRuntime[]; backgroundWork?: ArchiveBackgroundWork }>;
}

const transitions: Record<ArchiveIntentPhase, readonly ArchiveIntentPhase[]> = {
  waiting: ["waiting", "moving", "blocked", "cancelled"],
  moving: ["moving", "verifying", "blocked"],
  verifying: ["verifying", "completed", "blocked"],
  blocked: ["blocked", "waiting", "verifying", "cancelled"],
  completed: ["completed"],
  cancelled: ["cancelled"],
};

function validateIdentity(value: string, name: string): void {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || /[\0\r\n]/.test(value)) {
    throw new Error(`Invalid archive ${name}`);
  }
}

function validateInitialRuntimes(runtimes: ArchiveInitialRuntime[]): void {
  if (!Array.isArray(runtimes) || runtimes.length > 10_000) throw new Error("Invalid archive initial runtimes");
  const seen = new Set<string>();
  for (const runtime of runtimes) {
    if (!runtime || !["local", "sibling"].includes(runtime.location)) throw new Error("Invalid archive initial runtime");
    validateIdentity(runtime.sessionId, "initial session ID");
    validateIdentity(runtime.runtimeGeneration, "initial runtime generation");
    const key = `${runtime.location}\0${runtime.sessionId}`;
    if (seen.has(key)) throw new Error("Duplicate archive initial runtime");
    seen.add(key);
  }
}

const STRUCTURAL_BLOCKED_REASONS = new Set([
  "archive_source_unavailable",
  "archive_source_outside_session_root",
  "archive_child_requires_parent",
  "archive_bundle_identity_changed",
  "archive_bundle_conflict",
  "archive_runtime_identity_changed",
  "archive_sibling_upgrade_required",
  "archive_manifest_outside_session_roots",
  "archive_bundle_partially_moved_or_changed",
  "archive_bundle_changed_during_verification",
]);

export function isStructuralBlockedReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return STRUCTURAL_BLOCKED_REASONS.has(reason)
    || reason.startsWith("archive_recovery_failed:")
    || reason.startsWith("delete_")
    || reason.startsWith("delete_recovery_failed:");
}

export function sessionMoveDestination(intent: Pick<ArchiveIntent, "destination">): SessionMoveDestination {
  return intent.destination ?? "archive";
}

export function archiveIntentAllowedActionsFor(intent: Pick<ArchiveIntent, "phase" | "manifest">): ArchiveIntentAction[] {
  if (intent.phase === "waiting") return intent.manifest ? [] : ["cancel"];
  if (intent.phase === "blocked") return intent.manifest ? ["retry"] : ["retry", "cancel"];
  return [];
}

export function projectSessionMoveIntent(intent: ArchiveIntent) {
  return {
    operationId: intent.operationId,
    sessionId: intent.sessionId,
    deviceId: intent.deviceId,
    operation: sessionMoveDestination(intent),
    phase: intent.phase,
    revision: intent.revision,
    createdAt: intent.createdAt,
    updatedAt: intent.updatedAt,
    ...(intent.reason ? { reason: intent.reason } : {}),
    allowedActions: archiveIntentAllowedActionsFor(intent),
  };
}

function validateBackgroundWork(work: ArchiveBackgroundWork): void {
  if (!work || !["local", "sibling"].includes(work.location) || !["title", "recap", "edit", "suggester", "seeder"].includes(work.kind)) throw new Error("Invalid archive background work");
  validateIdentity(work.sessionId, "background session ID");
  validateIdentity(work.runtimeGeneration, "background runtime generation");
  validateIdentity(work.workId, "background work ID");
  if (work.startedAt !== undefined && (typeof work.startedAt !== "string" || work.startedAt.length > 64 || Number.isNaN(Date.parse(work.startedAt)))) {
    throw new Error("Invalid archive background start time");
  }
}

// Admission is bounded, while already-persisted manifests must remain recoverable.
const MAX_SESSION_REPARENT_CONTENT_BYTES = 16 * 1024 * 1024;

function validateManifest(manifest: ArchiveIntentManifest, sessionId: string, admission: boolean): void {
  const path = (value: unknown) => typeof value === "string" && value.length <= 4_096 && !value.includes("\0") && isAbsolute(value);
  if (!manifest || !path(manifest.sourcePath) || !path(manifest.targetPath) || manifest.sourcePath === manifest.targetPath
    || !Array.isArray(manifest.members) || manifest.members.length === 0 || manifest.members.length > 10_000
    || !Array.isArray(manifest.trees) || manifest.trees.length > 10_000) {
    throw new Error("Invalid archive bundle manifest");
  }
  const ids = new Set<string>();
  const sources = new Set<string>();
  const targets = new Set<string>();
  for (const member of manifest.members) {
    if (!member || !path(member.sourcePath) || !path(member.targetPath) || member.sourcePath === member.targetPath
      || !/^[a-f0-9]{64}$/.test(member.sourceSha256) || !/^[a-f0-9]{64}$/.test(member.targetSha256)) throw new Error("Invalid archive bundle member");
    validateIdentity(member.id, "bundle member ID");
    if (ids.has(member.id) || sources.has(member.sourcePath) || targets.has(member.targetPath)) throw new Error("Duplicate archive bundle member");
    ids.add(member.id); sources.add(member.sourcePath); targets.add(member.targetPath);
  }
  if (!manifest.members.some((member) => member.id === sessionId && member.sourcePath === manifest.sourcePath && member.targetPath === manifest.targetPath)) {
    throw new Error("Archive bundle manifest does not contain its parent");
  }
  for (const tree of manifest.trees) {
    if (!tree || !path(tree.sourcePath) || !path(tree.targetPath) || tree.sourcePath === tree.targetPath
      || !/^[a-f0-9]{64}$/.test(tree.sourceSha256) || !/^[a-f0-9]{64}$/.test(tree.targetSha256)
      || sources.has(tree.sourcePath) || targets.has(tree.targetPath)) throw new Error("Invalid archive bundle tree");
    sources.add(tree.sourcePath); targets.add(tree.targetPath);
  }
  if (manifest.destination !== undefined && !["archive", "delete"].includes(manifest.destination)) {
    throw new Error("Invalid session move destination");
  }
  if (manifest.reparentedChildren !== undefined) {
    if (!Array.isArray(manifest.reparentedChildren) || manifest.reparentedChildren.length > 10_000) {
      throw new Error("Invalid session reparent changes");
    }
    for (const change of manifest.reparentedChildren) {
      if (!change || !path(change.path) || typeof change.originalContent !== "string" || typeof change.nextContent !== "string"
        || (admission && (Buffer.byteLength(change.originalContent, "utf8") > MAX_SESSION_REPARENT_CONTENT_BYTES
          || Buffer.byteLength(change.nextContent, "utf8") > MAX_SESSION_REPARENT_CONTENT_BYTES))) {
        throw new Error("Invalid session reparent change");
      }
    }
  }
}

function initialize(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS archive_intents (
    operation_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, session_id TEXT NOT NULL,
    phase TEXT NOT NULL, revision INTEGER NOT NULL, json TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS archive_intents_active_session
    ON archive_intents(device_id, session_id)
    WHERE phase IN ('waiting','moving','verifying','blocked');`);
}

function hasTable(db: DatabaseSync): boolean {
  return Boolean(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='archive_intents'").get());
}

function decode(row: Record<string, unknown> | undefined): ArchiveIntent | null {
  if (!row) return null;
  const value = JSON.parse(String(row.json)) as ArchiveIntent;
  const destination = value && value.destination ? value.destination : "archive";
  if (!value || value.version !== 1 || value.operationId !== row.operation_id || value.deviceId !== row.device_id
    || value.sessionId !== row.session_id || value.phase !== row.phase || value.revision !== row.revision
    || !["archive", "delete"].includes(destination) || (value.allowReaderOwnedRecentWrite !== undefined && typeof value.allowReaderOwnedRecentWrite !== "boolean")
    || !Object.hasOwn(transitions, value.phase) || !Number.isSafeInteger(value.revision) || value.revision < 1
    || !value.owner || !Number.isSafeInteger(value.owner.pid) || value.owner.pid < 1
    || typeof value.owner.startToken !== "string" || !value.owner.startToken || typeof value.owner.instanceId !== "string" || !value.owner.instanceId
    || typeof value.createdAt !== "string" || typeof value.updatedAt !== "string"
    || (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > 2_000))) {
    throw new Error("Session move intent store contains an invalid record");
  }
  validateIdentity(value.operationId, "operation ID");
  validateIdentity(value.deviceId, "device ID");
  validateIdentity(value.sessionId, "session ID");
  validateInitialRuntimes(value.initialRuntimes);
  if (value.backgroundWork) validateBackgroundWork(value.backgroundWork);
  if (value.manualReviews !== undefined) {
    if (!Array.isArray(value.manualReviews) || value.manualReviews.length > 20) throw new Error("Invalid archive manual reviews");
    for (const review of value.manualReviews) {
      if (!review || typeof review.at !== "string" || typeof review.reason !== "string" || !review.reason || review.reason.length > 2_000) throw new Error("Invalid archive manual review");
      validateInitialRuntimes(review.initialRuntimes);
      if (review.backgroundWork) validateBackgroundWork(review.backgroundWork);
    }
  }
  if (value.manifest) validateManifest(value.manifest, value.sessionId, false);
  if (["moving", "verifying", "completed"].includes(value.phase) && !value.manifest) throw new Error("Session move manifest is missing");
  return { ...value, destination };
}

function byOperation(db: DatabaseSync, operationId: string): ArchiveIntent | null {
  return decode(db.prepare("SELECT operation_id,device_id,session_id,phase,revision,json FROM archive_intents WHERE operation_id=?").get(operationId));
}

function activeForSession(db: DatabaseSync, deviceId: string, sessionId: string): ArchiveIntent | null {
  return decode(db.prepare(`SELECT operation_id,device_id,session_id,phase,revision,json FROM archive_intents
    WHERE device_id=? AND session_id=? AND phase IN ('waiting','moving','verifying','blocked')`).get(deviceId, sessionId));
}

function write(db: DatabaseSync, intent: ArchiveIntent): void {
  db.prepare(`INSERT INTO archive_intents(operation_id,device_id,session_id,phase,revision,json)
    VALUES (?,?,?,?,?,?) ON CONFLICT(operation_id) DO UPDATE SET phase=excluded.phase,revision=excluded.revision,json=excluded.json`)
    .run(intent.operationId, intent.deviceId, intent.sessionId, intent.phase, intent.revision, JSON.stringify(intent));
}

/** One accepted archive per physical device/session, including after client reload. */
export async function reserveArchiveIntent(input: Pick<ArchiveIntent, "operationId" | "deviceId" | "sessionId" | "initialRuntimes"> & { reason?: string; destination?: SessionMoveDestination; allowReaderOwnedRecentWrite?: boolean }): Promise<{ intent: ArchiveIntent; created: boolean }> {
  validateIdentity(input.operationId, "operation ID");
  validateIdentity(input.deviceId, "device ID");
  validateIdentity(input.sessionId, "session ID");
  validateInitialRuntimes(input.initialRuntimes);
  const destination = input.destination ?? "archive";
  if (!["archive", "delete"].includes(destination)) throw new Error("Invalid session move destination");
  if (input.reason !== undefined && (!input.reason || input.reason.length > 2_000)) throw new Error("Invalid session move admission reason");
  const result = await withArchiveReceiptStore((db) => {
    initialize(db);
    const existing = byOperation(db, input.operationId);
    if (existing) {
      if (existing.deviceId !== input.deviceId || existing.sessionId !== input.sessionId) throw new Error("Archive operation ID belongs to another session");
      return { intent: existing, created: false };
    }
    const active = activeForSession(db, input.deviceId, input.sessionId);
    if (active) return { intent: active, created: false };
    const now = new Date().toISOString();
    const startToken = startIdentity(process.pid);
    if (typeof startToken !== "string" || !startToken || startToken.endsWith(":")) throw new Error("Archive owner identity is unavailable");
    const intent: ArchiveIntent = {
      version: 1, operationId: input.operationId, deviceId: input.deviceId, sessionId: input.sessionId, destination,
      ...(input.allowReaderOwnedRecentWrite ? { allowReaderOwnedRecentWrite: true } : {}),
      phase: "waiting", revision: 1, owner: { pid: process.pid, startToken, instanceId },
      initialRuntimes: input.initialRuntimes, ...(input.reason ? { reason: input.reason } : {}), createdAt: now, updatedAt: now,
    };
    write(db, intent);
    return { intent, created: true };
  });
  if (result.created) notifyArchiveIntents();
  return result;
}

/** A different live process must never be mistaken for an interrupted owner. */
export function archiveIntentOwnerStatus(intent: ArchiveIntent): "current" | "alive" | "gone" {
  if (intent.owner.pid === process.pid && intent.owner.instanceId === instanceId) return "current";
  return isAlive(intent.owner.pid, intent.owner.startToken) ? "alive" : "gone";
}

/** Queries do not create the database and always retain blocked archive intentions. */
export function readArchiveIntent(operationId: string, deviceId: string): ArchiveIntent | null {
  validateIdentity(operationId, "operation ID");
  validateIdentity(deviceId, "device ID");
  return readArchiveReceiptStore((db) => {
    if (!hasTable(db)) return null;
    const intent = byOperation(db, operationId);
    return intent?.deviceId === deviceId ? intent : null;
  }, null);
}

export function listSessionMoveIntents(deviceId: string): ArchiveIntent[] {
  validateIdentity(deviceId, "device ID");
  return readArchiveReceiptStore((db) => {
    if (!hasTable(db)) return [];
    return db.prepare(`SELECT operation_id,device_id,session_id,phase,revision,json FROM archive_intents
      WHERE device_id=? AND phase IN ('waiting','moving','verifying','blocked') ORDER BY operation_id`).all(deviceId)
      .map((row) => decode(row)).filter((intent): intent is ArchiveIntent => intent !== null);
  }, []);
}

/** Adopt a waiting intent after its owning process exited; dead local runtimes cannot keep writing. */
export async function adoptArchiveIntentAfterRestart(input: { deviceId: string; operationId: string; expectedRevision: number }): Promise<ArchiveIntent | null> {
  validateIdentity(input.operationId, "operation ID");
  validateIdentity(input.deviceId, "device ID");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error("Invalid archive revision");
  const next = await withArchiveReceiptStore((db) => {
    initialize(db);
    const previous = byOperation(db, input.operationId);
    if (!previous || previous.deviceId !== input.deviceId || previous.revision !== input.expectedRevision
      || previous.phase !== "waiting" || previous.manifest || archiveIntentOwnerStatus(previous) !== "gone") return null;
    const startToken = startIdentity(process.pid);
    if (typeof startToken !== "string" || !startToken || startToken.endsWith(":")) throw new Error("Archive owner identity is unavailable");
    const siblingRuntimes = previous.initialRuntimes.filter((runtime) => runtime.location === "sibling");
    const siblingWork = previous.backgroundWork?.location === "sibling" ? previous.backgroundWork : undefined;
    const droppedLocal = previous.initialRuntimes.length !== siblingRuntimes.length || (previous.backgroundWork && !siblingWork);
    if (droppedLocal) {
      console.warn(`[archive] previous owner exited during background work; resuming archive ${previous.operationId} for ${previous.sessionId}`);
    }
    const { reason: _reason, backgroundWork: _work, ...retained } = previous;
    void _reason; void _work;
    const reason = siblingWork ? previous.reason : "archive_recovered_after_restart";
    const next: ArchiveIntent = {
      ...retained,
      revision: previous.revision + 1,
      updatedAt: new Date().toISOString(),
      owner: { pid: process.pid, startToken, instanceId },
      initialRuntimes: siblingRuntimes,
      ...(siblingWork ? { backgroundWork: siblingWork } : {}),
      ...(reason ? { reason } : {}),
    };
    write(db, next);
    return next;
  });
  if (next) notifyArchiveIntents();
  return next;
}

/** Reopen a blocked intent under the current process without resubmitting unknown requests. */
export async function reopenBlockedArchiveIntent(input: { deviceId: string; operationId: string; expectedRevision: number; reason?: string | null }): Promise<ArchiveIntent | null> {
  validateIdentity(input.operationId, "operation ID");
  validateIdentity(input.deviceId, "device ID");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error("Invalid archive revision");
  if (input.reason != null && (typeof input.reason !== "string" || input.reason.length > 2_000)) throw new Error("Invalid archive reason");
  const next = await withArchiveReceiptStore((db) => {
    initialize(db);
    const previous = byOperation(db, input.operationId);
    if (!previous || previous.deviceId !== input.deviceId || previous.revision !== input.expectedRevision || previous.phase !== "blocked") return null;
    const startToken = startIdentity(process.pid);
    if (typeof startToken !== "string" || !startToken || startToken.endsWith(":")) throw new Error("Archive owner identity is unavailable");
    const { reason: _reason, backgroundWork: _work, ...retained } = previous;
    void _reason; void _work;
    const next: ArchiveIntent = {
      ...retained,
      phase: previous.manifest ? "verifying" : "waiting",
      revision: previous.revision + 1,
      updatedAt: new Date().toISOString(),
      owner: { pid: process.pid, startToken, instanceId },
      initialRuntimes: previous.manifest ? previous.initialRuntimes : [],
      ...(input.reason ? { reason: input.reason } : {}),
    };
    write(db, next);
    return next;
  });
  if (next) notifyArchiveIntents();
  return next;
}

/** CAS prevents a stale cancellation or worker from replacing a newer archive phase. */
export async function transitionArchiveIntent(input: {
  deviceId: string;
  operationId: string;
  expectedRevision: number;
  phase: ArchiveIntentPhase;
  reason?: string | null;
  initialRuntimes?: ArchiveInitialRuntime[];
  backgroundWork?: ArchiveBackgroundWork | null;
  manifest?: ArchiveIntentManifest;
}): Promise<ArchiveIntent | null> {
  validateIdentity(input.operationId, "operation ID");
  validateIdentity(input.deviceId, "device ID");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new Error("Invalid archive revision");
  if (input.reason != null && (typeof input.reason !== "string" || input.reason.length > 2_000)) throw new Error("Invalid archive reason");
  if (input.initialRuntimes) validateInitialRuntimes(input.initialRuntimes);
  if (input.backgroundWork) validateBackgroundWork(input.backgroundWork);
  const next = await withArchiveReceiptStore((db) => {
    initialize(db);
    const previous = byOperation(db, input.operationId);
    if (!previous || previous.deviceId !== input.deviceId || previous.revision !== input.expectedRevision) return null;
    if (!transitions[previous.phase].includes(input.phase)) throw new Error("Invalid archive phase transition");
    const manifest = input.manifest ?? previous.manifest;
    if (manifest) {
      validateManifest(manifest, previous.sessionId, Boolean(input.manifest));
      if ((manifest.destination ?? "archive") !== sessionMoveDestination(previous)) throw new Error("Session move destination cannot change");
    }
    if (previous.manifest && input.manifest && JSON.stringify(previous.manifest) !== JSON.stringify(input.manifest)) {
      throw new Error("Archive bundle manifest cannot change after admission");
    }
    if (["moving", "verifying", "completed"].includes(input.phase) && !manifest) {
      throw new Error("Archive bundle manifest is required before moving");
    }
    const initialRuntimes = input.initialRuntimes ?? previous.initialRuntimes;
    const backgroundWork = input.backgroundWork === undefined ? previous.backgroundWork : input.backgroundWork;
    if ((backgroundWork || initialRuntimes.length) && ["moving", "verifying", "completed", "cancelled"].includes(input.phase)) {
      throw new Error("Archive background work must be resolved first");
    }
    if (input.phase === "cancelled" && manifest) throw new Error("Archive move must be reconciled before cancellation");
    const { reason: _reason, backgroundWork: _backgroundWork, ...retained } = previous;
    void _reason; void _backgroundWork;
    const reason = input.reason === undefined ? previous.reason : input.reason;
    const next: ArchiveIntent = {
      ...retained, initialRuntimes, phase: input.phase, revision: previous.revision + 1, updatedAt: new Date().toISOString(),
      ...(reason ? { reason } : {}), ...(backgroundWork ? { backgroundWork } : {}), ...(manifest ? { manifest } : {}),
    };
    write(db, next);
    return next;
  });
  if (next) notifyArchiveIntents();
  return next;
}
