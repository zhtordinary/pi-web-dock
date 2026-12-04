import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { AssociationFileVersion, WorktreeAssociationHistory, WorktreeAssociationSession } from "./worktree-association-scan";

export interface AssociationScanRequest {
  id: number;
  sessions: readonly WorktreeAssociationSession[];
  projectRoot: string;
  paths: readonly string[];
  options: { retry?: boolean; maxBytes?: number; prioritySessionId?: string };
}

export interface AssociationScanResult {
  id: number;
  history: WorktreeAssociationHistory;
  verified: Array<{ id: string; path: string; version: AssociationFileVersion }>;
}

let worker: Worker | undefined;
let sequence = 0;
const pending = new Map<number, (result?: AssociationScanResult) => void>();
const MAX_PENDING_SCANS = 8;

export function readWorktreeAssociationSlice(
  sessions: AssociationScanRequest["sessions"], projectRoot: string, paths: readonly string[],
  options: AssociationScanRequest["options"],
): Promise<AssociationScanResult> {
  if (pending.size >= MAX_PENDING_SCANS) return Promise.resolve(unavailable());
  return new Promise(resolve => {
    const id = ++sequence;
    pending.set(id, result => resolve(result ?? unavailable()));
    try {
      if (!worker) {
        const started = new Worker(new URL("./worktree-association-worker.ts", import.meta.url));
        const fail = () => {
          if (worker !== started) return;
          worker = undefined;
          for (const finish of pending.values()) finish();
          pending.clear();
          void started.terminate();
          console.error("[pi-web] worktree association worker unavailable");
        };
        started.on("message", (result: AssociationScanResult) => {
          if (worker !== started) return;
          const finish = pending.get(result?.id);
          if (!finish) { fail(); return; }
          pending.delete(result.id);
          finish(result);
          if (!pending.size) started.unref();
        });
        started.once("error", fail);
        started.once("exit", fail);
        worker = started;
      }
      worker.ref();
      const selected = sessions.map(({ id, path, cwd, created, name }) => ({ id, path, cwd, created, name }));
      worker.postMessage({ id, sessions: selected, projectRoot, paths, options } satisfies AssociationScanRequest);
    } catch {
      pending.delete(id);
      if (!pending.size) worker?.unref();
      resolve(unavailable());
    }
  });
}

function unavailable(): AssociationScanResult {
  return { id: -1, verified: [], history: {
    records: [], bindings: [], failure: "unavailable", partial: true, incomplete: true, unknown: true, state: "unknown",
    progress: { running: false, processedBytes: 0, totalBytes: 0 },
  } };
}

/** Do not publish a result from a file replaced or edited while the worker reply was crossing threads. */
export async function verifyWorktreeAssociationResult({ history, verified }: AssociationScanResult): Promise<WorktreeAssociationHistory> {
  const changed = new Set<string>();
  for (let offset = 0; offset < verified.length; offset += 32) {
    await Promise.all(verified.slice(offset, offset + 32).map(async ({ id, path, version }) => {
      const current = await stat(path).catch(() => undefined);
      if (!current || current.dev !== version.dev || current.ino !== version.ino
        || current.size !== version.size || current.mtimeMs !== version.mtimeMs || current.ctimeMs !== version.ctimeMs) changed.add(id);
    }));
  }
  if (!changed.size) return history;
  return {
    ...history,
    records: history.records.filter(record => !changed.has(record.sessionId)),
    bindings: history.bindings.filter(record => !changed.has(record.sessionId)),
    partial: true, incomplete: true, unknown: true, state: "unknown", failure: "unavailable",
  };
}
