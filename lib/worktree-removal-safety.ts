import { execFile } from "child_process";
import { existsSync, lstatSync, realpathSync } from "fs";
import { promisify } from "util";
import { projectGitEnvironment } from "./git-environment.ts";
import { isPathWithinRoots } from "./path-security";
import { samePath } from "./paths";
import {
  getRpcSessionInfos,
  getSessionExecutionSnapshots,
  getWaitingForUserRpcSessionIds,
} from "./rpc-manager";
import { readSiblingExecution } from "./session-channel-control";
import { listAllSessions, listArchivedSessions } from "./session-reader";
import { worktreeFileIdentity } from "./worktree-bindings";
import { assertWorktreeDirectoryIdentity, collectWorktreeDirtySummaries, listWorktrees, type WorktreeDirectoryIdentity } from "./worktree";

const execFileAsync = promisify(execFile);

export interface WorktreeRemovalSafetyOptions {
  /** Explicit user confirmation that gitignored files inside the worktree may be removed. */
  allowIgnored?: boolean;
}

function isCwdWithinWorktree(cwd: string | undefined, roots: Set<string>): boolean {
  if (!cwd) return false;
  return isPathWithinRoots(existsSync(cwd) ? realpathSync(cwd) : cwd, roots);
}

async function assertMergedIntoMain(projectRoot: string, targetPath: string, hasBranch: boolean): Promise<void> {
  let targetHead = "";
  let mainHead = "";
  try {
    const env = projectGitEnvironment();
    const [targetOut, mainOut] = await Promise.all([
      execFileAsync("git", ["-C", targetPath, "rev-parse", "--verify", "HEAD"], { timeout: 8_000, env }),
      execFileAsync("git", ["-C", projectRoot, "rev-parse", "--verify", "HEAD"], { timeout: 8_000, env }),
    ]);
    targetHead = targetOut.stdout.trim();
    mainHead = mainOut.stdout.trim();
  } catch {
    throw new Error("Worktree safety unknown: commit ancestry is unavailable");
  }
  if (!targetHead || !mainHead) {
    throw new Error("Worktree safety unknown: commit ancestry is unavailable");
  }
  if (targetHead === mainHead) return;
  try {
    await execFileAsync("git", ["-C", projectRoot, "merge-base", "--is-ancestor", targetHead, mainHead], {
      timeout: 8_000,
      env: projectGitEnvironment(),
    });
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) {
      throw new Error(
        hasBranch
          ? "Worktree removal refused: worktree has unmerged commits"
          : "Worktree removal refused: detached HEAD has unmerged commits",
      );
    }
    throw new Error("Worktree safety unknown: commit ancestry is unavailable");
  }
}

/** Refuse removal when live sessions/processes occupy the checkout or unmerged/uncommitted work remains. */
export async function assertWorktreeRemovalSafe(
  cwd: string,
  path: string,
  options?: WorktreeRemovalSafetyOptions,
): Promise<WorktreeDirectoryIdentity> {
  const worktrees = await listWorktrees(cwd);
  const physicalPath = realpathSync(path);
  const stat = lstatSync(physicalPath, { bigint: true });
  const fileIdentity = worktreeFileIdentity(stat);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !fileIdentity) {
    throw new Error("Worktree safety unknown: directory identity is invalid");
  }
  const identity = { path: physicalPath, ...fileIdentity };
  const target = worktrees.find((worktree) => samePath(realpathSync(worktree.path), physicalPath));
  const projectRoot = worktrees.find((worktree) => worktree.isMain)?.path;
  if (!target || target.isMain || !projectRoot) throw new Error("Worktree removal refused: not a linked worktree of this repository");
  const roots = new Set([physicalPath]);
  if (worktrees.some((worktree) => !samePath(worktree.path, target.path) && isPathWithinRoots(realpathSync(worktree.path), roots))) {
    throw new Error("Worktree removal refused: another registered worktree is nested inside it");
  }
  const summary = (await collectWorktreeDirtySummaries([target])).get(target.path);
  if (!summary || summary.state === "unavailable") throw new Error("Worktree safety unknown: working tree status is unavailable");
  if (summary.hasUncommitted) throw new Error("Worktree contains modified or untracked files");
  if (summary.ignoredCount && !options?.allowIgnored) throw new Error("Worktree removal refused: ignored files are present");

  await assertMergedIntoMain(projectRoot, target.path, Boolean(target.branch));

  for (const [startingCwd, count] of globalThis.__piStartingSessionCwds ?? []) {
    if (count > 0 && isCwdWithinWorktree(startingCwd, roots)) {
      throw new Error("Worktree removal refused: an active session uses this directory");
    }
  }

  const rpcInfos = getRpcSessionInfos();
  const localSnapshots = getSessionExecutionSnapshots();
  const localWaiting = new Set(getWaitingForUserRpcSessionIds());
  for (const session of rpcInfos) {
    const exec = localSnapshots[session.id];
    const busy = exec?.active === true || (exec?.queuedCount ?? 0) > 0 || localWaiting.has(session.id);
    if (busy && isCwdWithinWorktree(session.cwd, roots)) {
      throw new Error("Worktree removal refused: an active session uses this directory");
    }
  }

  const sibling = await readSiblingExecution();
  if (!sibling.complete) throw new Error("Worktree safety unknown: another Reader channel is unavailable");
  const busySiblingIds = Object.entries(sibling.execution)
    .filter(([, state]) => state.active || state.queuedCount > 0)
    .map(([id]) => id);
  if (busySiblingIds.length > 0) {
    const [persisted, archived] = await Promise.all([
      listAllSessions({ readOnly: true }),
      listArchivedSessions({ readOnly: true }),
    ]);
    const sessionById = new Map<string, { cwd?: string }>();
    for (const session of [...persisted, ...archived, ...rpcInfos]) {
      sessionById.set(session.id, session);
    }
    for (const id of busySiblingIds) {
      const session = sessionById.get(id);
      if (!session) throw new Error("Worktree safety unknown: another Reader session could not be located");
      if (isCwdWithinWorktree(session.cwd, roots)) {
        throw new Error("Worktree removal refused: an active session uses this directory");
      }
    }
  }

  if (process.platform === "win32") throw new Error("Worktree safety unknown: process inspection is unavailable");
  try {
    const executable = process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
    const result = await execFileAsync(executable, ["-nP", "-t", "+D", physicalPath], { timeout: 15_000, maxBuffer: 1024 * 1024 });
    if (result.stderr.trim()) throw new Error("Worktree safety unknown: process inspection was incomplete");
    if (result.stdout.trim()) throw new Error("Worktree removal refused: a process is using this directory");
  } catch (error) {
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    if (!(failure.code === 1 && !String(failure.stdout ?? "").trim() && !String(failure.stderr ?? "").trim())) {
      if (error instanceof Error && error.message.startsWith("Worktree ")) throw error;
      throw new Error("Worktree safety unknown: process inspection was incomplete");
    }
  }
  assertWorktreeDirectoryIdentity(target.path, identity);
  return identity;
}
