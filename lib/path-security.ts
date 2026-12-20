import { realpathSync, statSync } from "fs";
import path from "path";
import { isWindowsAbsolutePath } from "./paths";

/**
 * Lexical containment check. Accepts either canonical form on both sides: it
 * re-resolves through path.win32/path.posix and case-folds on Windows, so
 * separator style and drive-letter case never decide the answer.
 */
export function isPathWithinRoots(target: string, roots: Set<string>): boolean {
  for (const root of roots) {
    const useWindowsRules = isWindowsAbsolutePath(target) || isWindowsAbsolutePath(root);
    const resolver = useWindowsRules ? path.win32 : path;
    const sep = useWindowsRules ? "\\" : path.sep;
    const normalized = resolver.resolve(target);
    const normalizedRoot = resolver.resolve(root);
    const comparable = useWindowsRules ? normalized.toLowerCase() : normalized;
    const comparableRoot = useWindowsRules ? normalizedRoot.toLowerCase() : normalizedRoot;
    const rootWithSep = comparableRoot.endsWith(sep) ? comparableRoot : comparableRoot + sep;
    if (comparable === comparableRoot || comparable.startsWith(rootWithSep)) return true;
  }
  return false;
}

/** The roots after resolving symbolic links, for comparing canonical paths. */
export function resolveRealRoots(roots: Set<string>): Set<string> {
  const realRoots = new Set<string>();
  for (const root of roots) {
    try {
      realRoots.add(realpathSync(root));
    } catch {
      // Ignore stale roots derived from removed sessions or worktrees.
    }
  }
  return realRoots;
}

/**
 * Whether `target` has a `..` segment. Node's realpathSync collapses `..`
 * before it follows links, while the filesystem applies it after, so
 * `root/link/..` authorizes as `root` but opens the directory holding the
 * link's target, outside the roots (#748). A backslash separates segments only
 * in Windows paths; elsewhere it is part of a file name.
 */
export function hasParentDirectorySegment(target: string): boolean {
  const separator = process.platform === "win32" || isWindowsAbsolutePath(target) ? /[\\/]/ : "/";
  return target.split(separator).includes("..");
}

/**
 * Detect an NTFS alternate data stream or attribute selector. A colon after
 * the drive prefix is a stream separator on Windows; on POSIX it remains a
 * legal filename character, so POSIX paths are left unchanged.
 */
export function hasWindowsStreamSegment(target: string): boolean {
  if (process.platform !== "win32" && !isWindowsAbsolutePath(target)) return false;
  const withoutPrefix = target.replace(/^[\\/]{2}[?.][\\/]/, "");
  const afterDrive = /^[a-zA-Z]:/.test(withoutPrefix) ? withoutPrefix.slice(2) : withoutPrefix;
  return afterDrive.includes(":");
}

export function isExistingPathWithinRoots(target: string, roots: Set<string>): boolean {
  if (hasParentDirectorySegment(target)) return false;
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
  } catch {
    return false;
  }
  return isPathWithinRoots(realTarget, resolveRealRoots(roots));
}

export const EXPLICIT_PATH_PROBE_MAX_LENGTH = 500;
export type ExplicitPathProbeAdmission =
  | { allowed: true; target: string }
  | { allowed: false; reason: "cwd-not-absolute" | "cwd-not-directory" | "cwd-outside-allow-list" | "target-empty" | "target-too-long" | "parent-segment" | "stream-segment" | "target-not-directory" | "target-outside-allow-list" };

/**
 * Conservative admission probe for a future explicit-path browser. It is not
 * a browse route: only an existing canonical directory inside the already
 * admitted roots can pass, and parent/stream syntax is rejected up front.
 */
export function admitExplicitPathProbe(cwd: string, target: string, roots: Set<string>): ExplicitPathProbeAdmission {
  if (!path.isAbsolute(cwd) && !isWindowsAbsolutePath(cwd)) return { allowed: false, reason: "cwd-not-absolute" };
  if (!target) return { allowed: false, reason: "target-empty" };
  if (target.length > EXPLICIT_PATH_PROBE_MAX_LENGTH) return { allowed: false, reason: "target-too-long" };
  if (hasParentDirectorySegment(target)) return { allowed: false, reason: "parent-segment" };
  if (hasWindowsStreamSegment(target)) return { allowed: false, reason: "stream-segment" };
  try {
    if (!statSync(cwd).isDirectory()) return { allowed: false, reason: "cwd-not-directory" };
  } catch {
    return { allowed: false, reason: "cwd-not-directory" };
  }
  if (!isExistingPathWithinRoots(cwd, roots)) return { allowed: false, reason: "cwd-outside-allow-list" };
  let realTarget: string;
  try {
    realTarget = realpathSync(target);
    if (!statSync(realTarget).isDirectory()) return { allowed: false, reason: "target-not-directory" };
  } catch {
    return { allowed: false, reason: "target-not-directory" };
  }
  if (!isExistingPathWithinRoots(target, roots)) return { allowed: false, reason: "target-outside-allow-list" };
  return { allowed: true, target: realTarget };
}
