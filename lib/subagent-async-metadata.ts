import { lstatSync, readdirSync, readFileSync, realpathSync, type Dirent } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve, sep } from "node:path";
import { asyncMetadataKey, asyncStatusChildId } from "./async-metadata-key";
import { getPiSessionRoots, readSessionId } from "./session-archive";

export interface AsyncModelMetadata {
  model?: string;
  modelProvider?: string;
  thinking?: string;
  agent?: string;
}

export interface AsyncStatusMetadataProjection {
  models: Record<string, AsyncModelMetadata>;
  childRootToWorkflow: Record<string, string>;
  sessions: Record<string, string>;
}

type JsonRecord = Record<string, unknown>;
const MAX_RUNS = 128;
const MAX_IDS = 512;
const MAX_TEXT = 160;
const LIVE_ASYNC_STATES = new Set(["queued", "running"]);
const NESTED_KEYS = ["children", "nestedChildren", "workflowChildren"] as const;

function tempScopeId(): string {
  if (typeof process.getuid === "function") return `uid-${process.getuid()}`;
  for (const key of ["USERNAME", "USER", "LOGNAME"] as const) {
    const value = process.env[key]?.trim();
    if (value) return `user-${value.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
  }
  try {
    const value = userInfo().username?.trim();
    if (value) return `user-${value.replace(/[^A-Za-z0-9._-]+/g, "-")}`;
  } catch {
    // Fall through to a shared scope.
  }
  return "shared";
}

function asyncRunRoot(): string {
  const configured = process.env.PI_SUBAGENTS_TEMP_ROOT?.trim();
  return join(configured ? resolve(configured) : join(tmpdir(), `pi-subagents-${tempScopeId()}`), "async-subagent-runs");
}

function record(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/[\r\n]+/g, " ").trim();
  return normalized ? normalized.slice(0, MAX_TEXT) : undefined;
}

function sessionMatches(statusSessionId: unknown, requestedSessionId: string): boolean {
  if (typeof statusSessionId !== "string") return false;
  const statusStr = statusSessionId.trim();
  const reqStr = requestedSessionId.trim();
  if (!statusStr || !reqStr) return false;
  if (statusStr === reqStr) return true;
  return statusStr.includes(reqStr) || reqStr.includes(statusStr);
}

function metadataFor(value: JsonRecord): AsyncModelMetadata | undefined {
  const model = text(value.model) ?? text(value.requestedModel);
  const modelProvider = text(value.modelProvider);
  const thinking = text(value.thinking);
  const agent = text(value.agent);
  if (!model && !modelProvider && !thinking && !agent) return undefined;
  return {
    ...(model ? { model } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...(thinking ? { thinking } : {}),
    ...(agent ? { agent } : {}),
  };
}

function statusSteps(status: JsonRecord): JsonRecord[] {
  return Array.isArray(status.steps) ? status.steps.filter(record) : [];
}

function readJson(path: string): JsonRecord | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    return record(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`);
}

function statusPathFor(root: string, entry: Dirent): string | undefined {
  const runPath = join(root, entry.name);
  try {
    const runStat = lstatSync(runPath);
    if (!runStat.isDirectory() || runStat.isSymbolicLink()) return undefined;
    const canonicalRoot = realpathSync(root);
    const canonicalRun = realpathSync(runPath);
    if (!isWithin(canonicalRoot, canonicalRun)) return undefined;
    const statusPath = join(runPath, "status.json");
    const statusStat = lstatSync(statusPath);
    if (!statusStat.isFile() || statusStat.isSymbolicLink()) return undefined;
    const canonicalStatus = realpathSync(statusPath);
    return canonicalStatus === join(canonicalRun, "status.json") ? statusPath : undefined;
  } catch {
    return undefined;
  }
}

function sessionIdForFile(value: unknown): string | undefined {
  const candidate = typeof value === "string" ? value.trim() : undefined;
  if (!candidate || !candidate.endsWith(".jsonl")) return undefined;
  const resolvedCandidate = resolve(candidate);
  try {
    const stat = lstatSync(resolvedCandidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }

  let canonicalCandidate: string;
  try {
    canonicalCandidate = realpathSync(resolvedCandidate);
  } catch {
    return undefined;
  }
  for (const root of [getPiSessionRoots().sessionsDir, getPiSessionRoots().archivedSessionsDir]) {
    try {
      if (!isWithin(realpathSync(root), canonicalCandidate)) continue;
      return readSessionId(resolvedCandidate);
    } catch {
      // Try the next controlled session root.
    }
  }
  return undefined;
}

function mergeMetadata(result: Map<string, AsyncModelMetadata>, key: string, metadata: AsyncModelMetadata | undefined): void {
  if (!metadata) return;
  const existing = result.get(key);
  if (existing) {
    result.set(key, { ...existing, ...metadata });
  } else if (result.size < MAX_IDS) {
    result.set(key, metadata);
  }
}

function setMetadata(result: Map<string, AsyncModelMetadata>, runId: string, path: readonly string[], value: JsonRecord): void {
  mergeMetadata(result, asyncMetadataKey(runId, path), metadataFor(value));
}

function setSessionLink(result: Map<string, string>, runId: string, path: readonly string[], value: JsonRecord): void {
  const sessionId = sessionIdForFile(value.sessionFile);
  if (sessionId && result.size < MAX_IDS) result.set(asyncMetadataKey(runId, path), sessionId);
}

function addNestedRun(
  result: Map<string, AsyncModelMetadata>,
  sessions: Map<string, string>,
  rootRunId: string,
  path: readonly string[],
  value: JsonRecord,
): void {
  setMetadata(result, rootRunId, path, value);
  setSessionLink(sessions, rootRunId, path, value);
  const steps = Array.isArray(value.steps) ? value.steps.filter(record) : [];
  if (steps.length === 1 && !metadataFor(value)) setMetadata(result, rootRunId, path, steps[0]);
  steps.forEach((step, index) => addStep(result, sessions, rootRunId, path, step, index));
  for (const key of NESTED_KEYS) {
    const nested = value[key];
    if (Array.isArray(nested)) {
      nested.filter(record).forEach((child, index) => {
        const childId = text(child.id) ?? `nested:${index}`;
        addNestedRun(result, sessions, rootRunId, [...path, childId], child);
      });
    }
  }
}

function addStep(
  result: Map<string, AsyncModelMetadata>,
  sessions: Map<string, string>,
  rootRunId: string,
  parentPath: readonly string[],
  step: JsonRecord,
  index: number,
): void {
  const childId = asyncStatusChildId(step, index);
  const path = [...parentPath, childId];
  setMetadata(result, rootRunId, path, step);
  setSessionLink(sessions, rootRunId, path, step);
  const children = step.children;
  if (Array.isArray(children)) {
    children.filter(record).forEach((child, childIndex) => {
      const nestedId = text(child.id) ?? `nested:${childIndex}`;
      addNestedRun(result, sessions, rootRunId, [...path, nestedId], child);
    });
  }
}

function rootMetadataForStatus(status: JsonRecord): AsyncModelMetadata | undefined {
  const direct = metadataFor(status);
  const steps = Array.isArray(status.steps) ? status.steps.filter(record) : [];
  const stepMetadata = steps.length === 1 ? metadataFor(steps[0]) : undefined;
  if (!direct && !stepMetadata) return undefined;
  return { ...stepMetadata, ...direct };
}

function projectStatus(
  status: JsonRecord,
  runId: string,
  statusesByRunId: ReadonlyMap<string, JsonRecord>,
  sessions: Map<string, string>,
): Map<string, AsyncModelMetadata> {
  const result = new Map<string, AsyncModelMetadata>();
  addNestedRun(result, sessions, runId, [], status);

  const steps = Array.isArray(status.steps) ? status.steps.filter(record) : [];
  steps.forEach((step, index) => {
    const childRunId = text(step.runId);
    const childStatus = childRunId ? statusesByRunId.get(childRunId) : undefined;
    const key = asyncMetadataKey(runId, [asyncStatusChildId(step, index)]);
    const childSessionId = sessionIdForFile(step.sessionFile) ?? sessionIdForFile(childStatus?.sessionFile);
    if (childSessionId && sessions.size < MAX_IDS) sessions.set(key, childSessionId);
    const childMetadata = childStatus ? rootMetadataForStatus(childStatus) : undefined;
    if (!childMetadata) return;
    mergeMetadata(result, key, childMetadata);
    mergeMetadata(result, key, metadataFor(step));
  });

  const parentRunId = text(status.parentWorkflowRunId) ?? text(status.parentRunId);
  const workflowKey = text(status.workflowKey);
  const rootMetadata = rootMetadataForStatus(status);
  if (parentRunId && workflowKey) {
    const key = asyncMetadataKey(parentRunId, [workflowKey]);
    const sessionId = sessionIdForFile(status.sessionFile);
    if (sessionId && sessions.size < MAX_IDS) sessions.set(key, sessionId);
    if (rootMetadata) mergeMetadata(result, key, rootMetadata);
  }
  return result;
}

function readSessionStatuses(sessionId: string, requestedRunIds: ReadonlySet<string> = new Set()): {
  statuses: Array<{ runId: string; status: JsonRecord }>;
  statusesByRunId: Map<string, JsonRecord>;
} {
  const statuses: Array<{ runId: string; status: JsonRecord }> = [];
  const statusesByRunId = new Map<string, JsonRecord>();
  if (!sessionId.trim()) return { statuses, statusesByRunId };

  let entries: Dirent[];
  try {
    entries = readdirSync(asyncRunRoot(), { withFileTypes: true });
  } catch {
    return { statuses, statusesByRunId };
  }

  const root = asyncRunRoot();
  const entriesByName = new Map(entries.map((entry) => [entry.name, entry]));
  const selectedEntries = new Map<string, Dirent>();
  for (const entry of entries.slice(0, MAX_RUNS)) selectedEntries.set(entry.name, entry);
  for (const runId of requestedRunIds) {
    const entry = entriesByName.get(runId);
    if (entry) selectedEntries.set(runId, entry);
  }

  for (const entry of selectedEntries.values()) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const statusPath = statusPathFor(root, entry);
    const status = statusPath ? readJson(statusPath) : undefined;
    const runId = status && (text(status.runId) ?? text(status.id));
    if (!status || !sessionMatches(status.sessionId, sessionId) || runId !== entry.name) continue;
    statuses.push({ runId, status });
    statusesByRunId.set(runId, status);
  }
  return { statuses, statusesByRunId };
}

function requestedRunIds(ids: ReadonlySet<string>): Set<string> {
  const runIds = new Set<string>();
  for (const id of ids) {
    const encodedRunId = id.split("::", 1)[0];
    if (!encodedRunId) continue;
    try {
      const runId = decodeURIComponent(encodedRunId);
      if (runId) runIds.add(runId);
    } catch {
      // Ignore malformed request ids; normal metadata remains bounded.
    }
  }
  return runIds;
}

function readChildRootToWorkflow(
  statuses: readonly { runId: string; status: JsonRecord }[],
  statusesByRunId: ReadonlyMap<string, JsonRecord>,
): Record<string, string> {
  const coverage = new Map<string, string>();
  for (const { runId, status } of statuses) {
    if (status.mode !== "workflow" || typeof status.state !== "string" || !LIVE_ASYNC_STATES.has(status.state)) continue;
    for (const step of statusSteps(status)) {
      const childRunId = text(step.runId);
      const childStatus = childRunId ? statusesByRunId.get(childRunId) : undefined;
      if (!childRunId || !childStatus || typeof childStatus.state !== "string" || !LIVE_ASYNC_STATES.has(childStatus.state)) continue;
      coverage.set(childRunId, runId);
    }
  }
  return Object.fromEntries(coverage);
}

export function readAsyncStatusMetadata(
  sessionId: string,
  ids: readonly string[],
): AsyncStatusMetadataProjection {
  const requested = new Set(ids.map((id) => id.trim()).filter(Boolean).slice(0, MAX_IDS));
  const { statuses, statusesByRunId } = readSessionStatuses(sessionId, requestedRunIds(requested));
  const childRootToWorkflow = readChildRootToWorkflow(statuses, statusesByRunId);
  if (!sessionId.trim() || requested.size === 0) return { models: {}, childRootToWorkflow, sessions: {} };

  const result = new Map<string, AsyncModelMetadata>();
  const sessions = new Map<string, string>();
  for (const { runId, status } of statuses) {
    for (const [key, metadata] of projectStatus(status, runId, statusesByRunId, sessions)) {
      if (requested.has(key)) mergeMetadata(result, key, metadata);
    }
    if (result.size >= requested.size && Array.from(requested).every((k) => Boolean(result.get(k)?.model && result.get(k)?.agent))) break;
  }
  return { models: Object.fromEntries(result), childRootToWorkflow, sessions: Object.fromEntries(sessions) };
}

export function readAsyncModelMetadata(sessionId: string, ids: readonly string[]): Record<string, AsyncModelMetadata> {
  return readAsyncStatusMetadata(sessionId, ids).models;
}
