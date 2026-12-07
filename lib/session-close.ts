import { getRpcSession, getRpcSessionTree } from "./rpc-manager";
import { getSessionBackgroundRunIds } from "./subagent-activity";
import { acquireStateWriteLock } from "./state-file-transaction";

export interface ExpectedArchiveRuntimes {
  operationId: string;
  generations: ReadonlyMap<string, string>;
  allowUnreadyBarrier?: boolean;
}

/** Closure refuses all owned work, including children whose files move with the parent. */
export async function closeIdleSession(sessionId: string, sessionFile: string, expected?: ExpectedArchiveRuntimes): Promise<void> {
  const parent = getRpcSession(sessionId);
  const runtimes = [...new Set([...(parent?.isAlive() ? [parent] : []), ...(sessionFile ? getRpcSessionTree(sessionFile) : [])])];
  const assertExpected = (rpc: typeof runtimes[number]) => {
    if (!expected) return;
    if (getRpcSession(rpc.sessionId) !== rpc || expected.generations.get(rpc.sessionId) !== rpc.getRuntimeGeneration()) {
      throw Object.assign(new Error("Session runtime changed before archive shutdown"), { code: "session_busy" });
    }
    if (expected.allowUnreadyBarrier) return;
    const observation = rpc.archiveBarrier("prepare", expected.operationId).observation;
    if (observation.status !== "ready" && observation.status !== "not_present") {
      throw Object.assign(new Error("Session background work is not ready for archive shutdown"), { code: "session_busy" });
    }
  };
  const identities = [{ id: sessionId, path: sessionFile }, ...runtimes.map(rpc => ({ id: rpc.sessionId, path: rpc.sessionFile }))];
  for (const identity of identities) {
    const background = getSessionBackgroundRunIds(identity);
    if (background.length) throw Object.assign(new Error(`Session has active background tasks: ${background.join(", ")}`), { code: "session_busy" });
  }
  for (const rpc of runtimes) {
    assertExpected(rpc);
    const execution = rpc.getExecutionState();
    if (rpc.isRunning() || execution.active || execution.queuedCount > 0) {
      throw Object.assign(new Error("Session is busy; stop its execution and recall queued messages before archiving"), { code: "session_busy" });
    }
  }
  for (const rpc of runtimes) {
    assertExpected(rpc);
    const execution = rpc.getExecutionState();
    if (getSessionBackgroundRunIds({ id: rpc.sessionId, path: rpc.sessionFile }).length || rpc.isRunning() || execution.active || execution.queuedCount > 0) {
      throw Object.assign(new Error("Session became busy before shutdown"), { code: "session_busy" });
    }
    rpc.setUnattendedEnabled(false);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([rpc.shutdown(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Session shutdown not confirmed")), 10_000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
    // UI disposal can finish before the last native writer releases ownership.
    if (rpc.sessionFile) {
      const release = acquireStateWriteLock(rpc.sessionFile);
      release();
    }
  }
}
