import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, realpathSync, statSync } from "node:fs";
import { normalize } from "node:path";
import { sameWorktreeFileIdentity, worktreeFileIdentity, type WorktreeFileIdentity } from "./worktree-bindings";

export interface WorktreePhysicalIdentity {
  path: string;
  identity: WorktreeFileIdentity;
}

function comparablePath(value: string): string {
  const normalized = normalize(value.replace(/\\/g, "/").replace(/\/+$/, "") || "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Require a real, currently registered Git worktree directory before binding it. */
export function verifyRegisteredWorktreeIdentity(
  worktreePath: string,
  registeredPaths: readonly string[],
): WorktreePhysicalIdentity {
  const registered = registeredPaths.find((candidate) => comparablePath(candidate) === comparablePath(worktreePath));
  if (!registered) throw new Error("worktreePath is not a registered worktree of this project");
  const requested = lstatSync(worktreePath, { bigint: true });
  const listed = lstatSync(registered, { bigint: true });
  if (!requested.isDirectory() || requested.isSymbolicLink() || !listed.isDirectory() || listed.isSymbolicLink()) {
    throw new Error("worktreePath must be a real worktree directory");
  }
  const requestedIdentity = worktreeFileIdentity(requested);
  const listedIdentity = worktreeFileIdentity(listed);
  if (!requestedIdentity || !listedIdentity) throw new Error("worktreePath identity is unavailable");
  if (comparablePath(realpathSync.native(worktreePath)) !== comparablePath(realpathSync.native(registered))) {
    throw new Error("worktreePath is not the registered physical directory");
  }
  if (!sameWorktreeFileIdentity(listed, requestedIdentity) || !sameWorktreeFileIdentity(requested, listedIdentity)) {
    throw new Error("worktreePath identity changed while validating");
  }
  return { path: normalize(realpathSync.native(registered)), identity: requestedIdentity };
}
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { addWorktree, isWorktreeRegistered, listWorktrees } from "./worktree";
import { appendWorktreeBinding, WORKTREE_CREATION_CUSTOM_TYPE } from "./worktree-bindings";

/** Persist an entry before using it to authorize or confirm a Git mutation. */
function appendDurably(manager: SessionManager, append: () => boolean): void {
  const path = manager.getSessionFile();
  if (!path) throw new Error("A persisted session is required to create an associated worktree");
  const before = statSync(path, { bigint: true });
  const beforeIdentity = worktreeFileIdentity(before);
  if (!before.isFile() || !beforeIdentity) throw new Error("Session file is unavailable");
  if (!append()) return;
  const fd = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd, { bigint: true });
    if (!after.isFile() || !sameWorktreeFileIdentity(after, beforeIdentity) || after.size <= before.size) {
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
    const worktrees = await listWorktrees(cwd);
    const verified = verifyRegisteredWorktreeIdentity(intent.worktreePath, worktrees.map((worktree) => worktree.path));
    const directory = lstatSync(verified.path, { bigint: true });
    const directoryIdentity = worktreeFileIdentity(directory);
    if (!directoryIdentity) throw new Error("Created worktree identity is unavailable");
    appendDurably(manager, () => appendWorktreeBinding(manager, {
      projectRoot: intent!.projectRoot,
      worktreePath: verified.path,
      relation: "creator",
      worktreeIdentity: verified.identity,
    }));
    const after = lstatSync(verified.path, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || !sameWorktreeFileIdentity(after, directoryIdentity)) {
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
