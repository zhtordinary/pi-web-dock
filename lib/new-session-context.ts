/** Resolve a removed worktree to its project root before starting a session. */
export function newSessionCwdOf(cwd: string | null, removedCwd: string | null, projectRoot: string | null | undefined): string | null {
  return cwd !== null && cwd === removedCwd && projectRoot ? projectRoot : cwd;
}

/** A removed directory without a usable project root cannot start a session. */
export function newSessionCwdIsGone(cwd: string | null, removedCwd: string | null, projectRoot: string | null | undefined): boolean {
  return cwd !== null && newSessionCwdOf(cwd, removedCwd, projectRoot) === removedCwd;
}
