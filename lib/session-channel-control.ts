import type { SessionExecutionState } from "./session-execution";
import { isArchiveBarrierObservation, type ArchiveRuntimeBarrier } from "./session-archive-barrier.ts";

export interface SiblingExecutionObservation {
  execution: Record<string, SessionExecutionState>;
  complete: boolean;
}

function isExecutionState(value: unknown): value is SessionExecutionState {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const state = value as SessionExecutionState;
  return typeof state.active === "boolean" && typeof state.parentActive === "boolean" && typeof state.retrying === "boolean"
    && Array.isArray(state.backgroundRunIds) && state.backgroundRunIds.every((id) => typeof id === "string")
    && Number.isSafeInteger(state.queuedCount) && state.queuedCount >= 0;
}

function siblingOrigin(): string | null {
  const port = process.env.PI_WEB_BOUND_PORT;
  return port === "30141" ? "http://127.0.0.1:30142" : port === "30142" ? "http://127.0.0.1:30141" : null;
}

function siblingHeaders(origin: string): Record<string, string> {
  const password = process.env.PI_WEB_PASSWORD;
  const authorization = password ? `Basic ${Buffer.from(`pi:${password}`, "utf8").toString("base64")}` : undefined;
  return { "Content-Type": "application/json", Origin: origin, ...(authorization ? { Authorization: authorization } : {}) };
}

/** Only a refused listener is absent; timeout and incompatible versions remain unknown. */
async function siblingRequest(path: string, method: "GET" | "POST" | "PATCH", body: Record<string, unknown> = {}) {
  const origin = siblingOrigin();
  if (!origin) return null;
  let response: Response;
  try {
    response = await fetch(`${origin}${path}`, {
      method,
      headers: siblingHeaders(origin),
      ...(method !== "GET" ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(method === "GET" ? 5_000 : 20_000), redirect: "error",
    });
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") return null;
    throw new Error(`Sibling Reader ${method} could not be confirmed: ${String(error)}`);
  }
  if (response.status === 404) throw Object.assign(new Error("Sibling Reader control endpoint is unavailable"), { code: "sibling_control_unsupported" });
  const result = await response.json();
  // GET /api/agent/running predates protocol=1. Read-only observation may
  // consume its runningSessionIds, but control endpoints remain strict below.
  if (method === "GET" && response.ok && result && result.protocol !== 1
    && Array.isArray(result.runningSessionIds) && result.runningSessionIds.every((id: unknown) => typeof id === "string")) return result;
  if (!response.ok || result?.protocol !== 1) throw new Error(result?.error ?? "Sibling Reader requires a compatible session-control version");
  return result;
}

/** Read the live runtime generation without starting or mutating a session. */
export async function readSiblingRuntimeGeneration(sessionId: string): Promise<string | null> {
  const origin = siblingOrigin();
  if (!origin) return null;
  let response: Response;
  try {
    response = await fetch(`${origin}/api/agent/${encodeURIComponent(sessionId)}/live?limit=1&maxBytes=4096`, {
      headers: siblingHeaders(origin), signal: AbortSignal.timeout(5_000), redirect: "error", cache: "no-store",
    });
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") return null;
    throw new Error("Sibling runtime generation could not be confirmed");
  }
  const value = await response.json();
  if (value?.sessionId !== sessionId) throw new Error("Sibling runtime identity is incompatible");
  if (value.runtimeStatus === "not_live") return null;
  if (value.runtimeStatus === "live" && typeof value.bootId === "string" && value.bootId && value.bootId.length <= 200) return value.bootId;
  throw new Error("Sibling runtime generation is unavailable");
}

export async function controlSiblingSession(sessionId: string, action: "stop" | "shutdown") {
  const result = await siblingRequest(`/api/sessions/${encodeURIComponent(sessionId)}/${action}?local=1`, "POST") as {
    protocol: number; sessionId: string; ok?: boolean; hadRuntime?: boolean; stopped?: boolean; queuedCount?: number; errors?: string[];
  } | null;
  if (result && result.sessionId !== sessionId) throw new Error("Sibling Reader returned an incompatible session identity");
  if (result && action === "shutdown" && result.ok !== true) throw new Error("Sibling Reader shutdown was not confirmed");
  return result;
}

/** Route a rename to the paired Reader when it owns the live runtime. */
export async function renameSiblingSession(sessionId: string, name: string): Promise<{ protocol: number; sessionId: string; ok?: boolean } | null> {
  const result = await siblingRequest(`/api/sessions/${encodeURIComponent(sessionId)}?local=1`, "PATCH", { name }) as {
    protocol: number; sessionId: string; ok?: boolean;
  } | null;
  if (!result) return null;
  if (result.sessionId !== sessionId) throw new Error("Sibling Reader returned an incompatible session identity");
  if (result.ok !== true) throw new Error("Sibling Reader rename was not confirmed");
  return result;
}

/** A runtime reported absent still requires later lifecycle and transcript-write leases. */
export async function controlSiblingArchiveBarrier(sessionId: string, action: "prepare" | "release", operationId: string): Promise<({ sessionId: string; hadRuntime: false } | ({ sessionId: string; hadRuntime: true } & ArchiveRuntimeBarrier)) | null> {
  const result = await siblingRequest(`/api/sessions/${encodeURIComponent(sessionId)}/archive-barrier?local=1`, "POST", { action, operationId });
  if (!result) return null;
  if (result.archiveBarrier !== 2) throw Object.assign(new Error("Sibling Reader requires a compatible archive barrier"), { code: "sibling_archive_unsupported" });
  if (result.sessionId !== sessionId || typeof result.hadRuntime !== "boolean") throw new Error("Sibling archive barrier returned an incompatible session identity");
  if (!result.hadRuntime) return { sessionId, hadRuntime: false };
  if (typeof result.runtimeGeneration !== "string" || !result.runtimeGeneration || !isArchiveBarrierObservation(result.observation) || !isExecutionState(result.execution)) {
    throw new Error("Sibling archive barrier observation is unavailable");
  }
  return { sessionId, hadRuntime: true, runtimeGeneration: result.runtimeGeneration, observation: result.observation, execution: result.execution };
}

export async function closeSiblingArchiveRuntimes(sessionId: string, operationId: string, generations: ReadonlyMap<string, string>, allowUnreadyBarrier = false): Promise<void> {
  const expected = [...generations].map(([id, runtimeGeneration]) => ({ sessionId: id, runtimeGeneration }));
  try {
    const result = await siblingRequest(`/api/sessions/${encodeURIComponent(sessionId)}/archive-barrier?local=1`, "POST", {
      action: "close",
      operationId,
      expected,
      ...(allowUnreadyBarrier ? { allowUnreadyBarrier: true } : {}),
    });
    if (!result) return;
    if (result.archiveBarrier !== 2) throw Object.assign(new Error("Sibling Reader requires a compatible archive barrier"), { code: "sibling_archive_unsupported" });
    if (result.sessionId !== sessionId || typeof result.hadRuntime !== "boolean" || (result.hadRuntime && result.closed !== true)) {
      throw new Error("Sibling archive shutdown was not confirmed");
    }
  } catch (error) {
    if (allowUnreadyBarrier && error instanceof Error && error.message.includes("not ready for archive shutdown")) {
      await controlSiblingSession(sessionId, "shutdown");
      return;
    }
    throw error;
  }
}

/** A single process-local snapshot; this endpoint never queries its sibling recursively. */
export async function readSiblingExecution(): Promise<SiblingExecutionObservation> {
  try {
    const result = await siblingRequest("/api/agent/running", "GET");
    if (!result) return { execution: {}, complete: true };
    if (result.protocol !== 1) {
      const execution = Object.fromEntries(result.runningSessionIds.map((id: string) => [id, {
        parentActive: true, retrying: false, unattended: false, backgroundRunIds: [], queuedCount: 0, active: true,
      }]));
      return { execution, complete: false };
    }
    if (!result.execution || typeof result.execution !== "object" || Array.isArray(result.execution)) throw new Error("Sibling execution snapshot unavailable");
    for (const state of Object.values(result.execution)) if (!isExecutionState(state)) throw new Error("Invalid sibling execution snapshot");
    return { execution: result.execution, complete: true };
  } catch {
    // Read-only activity must remain available while the paired port is old,
    // timing out, or otherwise unable to prove its execution snapshot.
    return { execution: {}, complete: false };
  }
}
