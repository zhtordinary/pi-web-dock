import { localDeviceId } from "./activity-peers";
import { projectIdentityKey } from "./project-identity";
import { getRpcSession } from "./rpc-manager";
import { readSessionIdentityLookup, SessionInventoryError, SessionPathConflictError } from "./session-reader";
import { setSessionStorage } from "./session-storage-state";
import { resolveProject } from "./worktree";

/** Resolve only the selected identity and project, never wait on catalog Git enrichment. */
export async function selectSessionStorage(id: string, scope: Parameters<typeof setSessionStorage>[1]) {
  const deviceId = localDeviceId();
  const [active, archived] = await Promise.all([readSessionIdentityLookup(false), readSessionIdentityLookup(true)]);
  const a = active.find(id);
  const b = archived.find(id);
  if (a && b) throw new SessionPathConflictError(id);
  const runtime = !a && !b ? getRpcSession(id) : undefined;
  const cwd = a?.cwd ?? b?.cwd ?? (runtime?.isAlive() ? runtime.cwd : undefined);
  const project = cwd ? await resolveProject(cwd) : undefined;
  if (!(await Promise.all([active.isCurrent(), archived.isCurrent()])).every(Boolean) || (runtime && !runtime.isAlive())) {
    throw new SessionInventoryError("changed");
  }
  if (!project) {
    if (a || b) throw new SessionInventoryError("unavailable");
    return { error: "Session not found", status: 404 } as const;
  }
  const storage = setSessionStorage(id, scope, { deviceId, projectKey: projectIdentityKey(project.projectRoot) });
  return storage ? { storage } : { error: "the session's device is hidden", status: 409 } as const;
}

export function sessionStorageErrorStatus(error: unknown): number {
  if (error instanceof SessionPathConflictError) return 409;
  if (error instanceof SessionInventoryError) return error.code === "session_inventory_changed" ? 409 : 503;
  return 500;
}
