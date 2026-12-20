import { installExtensionProcessGuard } from "@/lib/extension-process-guard";
import { configureHttpDispatcher } from "@/lib/http-dispatcher";
import { registerForegroundHttpPriority } from "@/lib/foreground-http-priority";
import { closeAllAgentEventStreams } from "@/lib/agent-event-stream";
import { closeSessionWaitRuntime, initializeSessionWaitRuntime } from "@/lib/session-waits";
import { exitWithLauncher, ignoreClosedOutput } from "@/lib/server-process";

export function registerNodeInstrumentation(): void {
  // A closed launcher/terminal must not cause an uncaught EPIPE loop, and a
  // server with no launcher must stop itself rather than become an orphan.
  ignoreClosedOutput();
  exitWithLauncher();

  // First, before any session loads an extension: extensions share this process, and
  // a crash handler of theirs that throws must not end every other session with it.
  if (installExtensionProcessGuard()) console.log("[pi-web] extension process guard installed");
  registerForegroundHttpPriority();
  configureHttpDispatcher();
  initializeSessionWaitRuntime();
  void import("@/lib/rpc-manager").then(({ initializeQuestionAnalysisRuntime }) => initializeQuestionAnalysisRuntime())
    .catch((error) => console.error("[pi-web] pending terminology startup recovery failed:", error));
  let shuttingDown = false;
  let closeWorktreeAssociations: (() => void) | undefined;
  void import("@/lib/worktree-association-runtime").then(({ initializeWorktreeAssociationRuntime, closeWorktreeAssociationRuntime }) => {
    if (shuttingDown) return;
    closeWorktreeAssociations = closeWorktreeAssociationRuntime;
    initializeWorktreeAssociationRuntime();
  }).catch((error) => console.error("[pi-web] worktree association startup failed:", error));
  let closeArchiveRecovery: (() => void) | undefined;
  void import("@/lib/session-archive-runtime").then(({ initializeArchiveRecoveryRuntime, closeArchiveRecoveryRuntime }) => {
    if (shuttingDown) return;
    closeArchiveRecovery = closeArchiveRecoveryRuntime;
    initializeArchiveRecoveryRuntime();
  }).catch((error) => console.error("[pi-web] archive startup recovery failed:", error));

  // In production Next 16 answers SIGINT/SIGTERM with server.close() and waits
  // for every connection to end, without a timeout. SSE streams only end when
  // the client disconnects, so close them here or the process never exits.
  const shutdownStreams = () => {
    shuttingDown = true;
    closeArchiveRecovery?.();
    closeWorktreeAssociations?.();
    closeSessionWaitRuntime();
    closeAllAgentEventStreams();
  };
  process.on("SIGINT", shutdownStreams);
  process.on("SIGTERM", shutdownStreams);
}
