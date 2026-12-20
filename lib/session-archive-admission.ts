import { resolve, sep } from "node:path";
import { localDeviceId } from "./activity-peers";
import { getPiSessionRoots, listSideSessionFiles, readSessionArchiveMembers, readSideParentSessionId } from "./session-archive";
import { listSessionMoveIntents } from "./session-archive-intent";
import { isPiSubagentSessionPath, resolvePiSubagentBundleRoot } from "./session-child-tree";
import { resolveSessionPath } from "./session-reader";

/** Do not restart a pending bundle's extensions while a paid outcome may be unknown. */
export async function assertArchiveRuntimeAllowed(sessionId: string, sessionFile: string): Promise<void> {
  const intents = listSessionMoveIntents(localDeviceId());
  if (!intents.length) return;
  const roots = getPiSessionRoots();
  const root = sessionFile ? resolvePiSubagentBundleRoot(sessionFile, roots) : "";
  const sideParentId = root ? readSideParentSessionId(root) : undefined;
  const archivedRoot = resolve(roots.archivedSessionsDir);
  const archivedSession = Boolean(root) && (root === archivedRoot || root.startsWith(`${archivedRoot}${sep}`));
  for (const intent of intents) {
    if (intent.sessionId === sessionId || intent.sessionId === sideParentId || intent.manifest?.members.some((member) => member.id === sessionId)) {
      throw Object.assign(new Error("Session archive is pending; resolve or cancel it before starting the runtime"), { code: "session_archive_pending" });
    }
    if (!sessionFile) continue;
    // An archived file cannot be a member of an active, manifest-less archive
    // intent. Do not scan the active catalog for unrelated intents while merely
    // reading or restoring archived history.
    if (archivedSession && !intent.manifest) continue;
    const parents = intent.manifest
      ? [intent.manifest.sourcePath, intent.manifest.targetPath]
      : [await resolveSessionPath(intent.sessionId, { archived: false })].filter((path): path is string => Boolean(path));
    const roots = parents.flatMap((parent) => [parent, ...listSideSessionFiles(parent, intent.sessionId)]);
    if (roots.some((root) => resolve(root) === resolve(sessionFile) || isPiSubagentSessionPath(root, sessionFile))
      || parents.some((parent) => [...readSessionArchiveMembers(parent, intent.sessionId).keys()].some((file) => resolve(file) === resolve(sessionFile)))) {
      throw Object.assign(new Error("Session bundle archive is pending; resolve or cancel it before starting the runtime"), { code: "session_archive_pending" });
    }
  }
}
