import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, statSync } from "node:fs";
import { normalize } from "node:path";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { addWorktree, isWorktreeRegistered, listWorktrees } from "./worktree";
import { appendWorktreeBinding, WORKTREE_CREATION_CUSTOM_TYPE } from "./worktree-bindings";

/** Persist an entry before using it to authorize or confirm a Git mutation. */
function appendDurably(manager: SessionManager, append: () => boolean): void {
  const path = manager.getSessionFile();
  if (!path) throw new Error("A persisted session is required to create an associated worktree");
  const before = statSync(path);
  if (!before.isFile()) throw new Error("Session file is unavailable");
  if (!append()) return;
  const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size <= before.size) {
      throw new Error("Session file changed while recording worktree creation");
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Create through Reader and record a creator only after Git confirms the new checkout. */
export async function createManagedWorktree(
  cwd: string,
  branch: string,
  manager: SessionManager,
  isCurrent: () => boolean,
  signal?: AbortSignal,
  baseRef?: string,
): Promise<{ path: string; branch: string }> {
  const sessionId = manager.getSessionId();
  const operationId = randomUUID();
  let intent: { projectRoot: string; worktreePath: string } | undefined;
  let begun = false;
  const current = () => isCurrent() && manager.getSessionId() === sessionId;
  const appendEvent = (action: "begin" | "settled") => {
    if (!intent || !current()) throw new Error("Session identity changed during worktree creation");
    appendDurably(manager, () => {
      manager.appendCustomEntry(WORKTREE_CREATION_CUSTOM_TYPE, { version: 1, action, operationId, ...intent });
      return true;
    });
  };
  try {
    const result = await addWorktree(cwd, branch, (projectRoot, worktreePath) => {
      if (signal?.aborted) throw new Error("Worktree creation was cancelled before Git started");
      intent = { projectRoot: normalize(projectRoot), worktreePath: normalize(worktreePath) };
      appendEvent("begin");
      begun = true;
    }, baseRef);
    if (!intent || signal?.aborted || !current()) throw new Error("Worktree creation outcome requires verification");
    const registered = (await listWorktrees(cwd)).some((worktree) => normalize(worktree.path) === intent!.worktreePath);
    if (!registered) throw new Error("Created worktree is not registered in Git");
    const directory = lstatSync(intent.worktreePath);
    if (!directory.isDirectory() || directory.isSymbolicLink() || !Number.isSafeInteger(directory.dev)
      || !Number.isSafeInteger(directory.ino) || directory.dev < 0 || directory.ino <= 0) {
      throw new Error("Created worktree identity is unavailable");
    }
    appendDurably(manager, () => appendWorktreeBinding(manager, {
      projectRoot: intent!.projectRoot,
      worktreePath: intent!.worktreePath,
      relation: "creator",
      worktreeIdentity: { dev: directory.dev, ino: directory.ino },
    }));
    const after = lstatSync(intent.worktreePath);
    if (!after.isDirectory() || after.isSymbolicLink() || after.dev !== directory.dev || after.ino !== directory.ino) {
      throw new Error("Created worktree identity changed while recording");
    }
    appendEvent("settled");
    return result;
  } catch (error) {
    let noCheckout = false;
    if (begun && intent && current()) {
      try {
        if (!await isWorktreeRegistered(cwd, intent.worktreePath)
          && !lstatSync(intent.worktreePath, { throwIfNoEntry: false })) {
          appendEvent("settled");
          noCheckout = true;
        }
      } catch { /* An unverified outcome remains unknown. */ }
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(intent && !noCheckout ? `${message}; inspect ${intent.worktreePath} before retrying` : message);
  }
}
