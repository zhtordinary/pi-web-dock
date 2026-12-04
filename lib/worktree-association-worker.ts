import { parentPort } from "node:worker_threads";
import { scanWorktreeAssociations, type AssociationFileVersion } from "./worktree-association-scan.ts";
import type { AssociationScanRequest, AssociationScanResult } from "./worktree-association-reader";

const port = parentPort;
if (!port) throw new Error("Worktree association scan requires a worker port");
port.on("message", ({ id, sessions, projectRoot, paths, options }: AssociationScanRequest) => {
  const verified: AssociationScanResult["verified"] = [];
  const history = scanWorktreeAssociations(sessions, projectRoot, paths, options, (session, version: AssociationFileVersion) => {
    verified.push({ id: session.id, path: session.path, version });
  });
  port.postMessage({ id, history, verified } satisfies AssociationScanResult);
});
