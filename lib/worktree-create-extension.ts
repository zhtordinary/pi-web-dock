import { defineTool, type InlineExtension, type SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createManagedWorktree } from "./worktree-managed";
import { BUILTIN_RUNTIME_EXTENSION_NAMES } from "./builtin-runtime-extensions";

type Owner = { cwd: string; inner: { sessionManager: SessionManager; getActiveToolNames(): string[] }; isAlive(): boolean };

/** Expose creation only in normal Reader sessions; strict tool scopes remain unchanged. */
export function createWorktreeCreateExtension(getOwner: (id: string) => Owner | undefined): InlineExtension {
  return {
    name: BUILTIN_RUNTIME_EXTENSION_NAMES.worktreeCreate,
    hidden: true,
    factory: (pi) => {
      pi.registerTool(defineTool({
        name: "reader_worktree_create",
        label: "Create worktree",
        description: "Create a branch worktree in the calling Reader session's project and record that session as its creator. Uses the project's .worktrees directory; an optional baseRef selects the starting commit of a new branch, otherwise it uses an existing local branch or fetched origin branch, or HEAD. On an unknown outcome inspect the reported path before retrying.",
        promptSnippet: "Create an associated Git worktree for the calling session",
        promptGuidelines: ["Use reader_worktree_create for an authorized worktree creation when its branch and base behavior fit the task; external shell creation cannot always be attributed."],
        parameters: Type.Object({
          branch: Type.String({ minLength: 1, description: "Branch to check out or create" }),
          baseRef: Type.Optional(Type.String({ minLength: 1, maxLength: 512, description: "Optional starting commit or ref for a new branch; cannot be used with an existing branch" })),
        }),
        async execute(_toolCallId, params, signal, _onUpdate, ctx) {
          const id = ctx.sessionManager.getSessionId();
          const owner = getOwner(id);
          if (!owner?.isAlive() || owner.inner.sessionManager !== ctx.sessionManager) {
            throw new Error("Calling Reader session identity is unavailable");
          }
          if (!owner.inner.getActiveToolNames().some((name) => name === "bash" || name === "powershell")) {
            throw new Error("A shell tool must be active to create a worktree");
          }
          const result = await createManagedWorktree(owner.cwd, params.branch, owner.inner.sessionManager,
            () => getOwner(id) === owner && owner.isAlive() && owner.inner.sessionManager.getSessionId() === id, signal, params.baseRef);
          return { content: [{ type: "text", text: `Created ${result.path} on ${result.branch}; creator session ${id}.` }], details: result };
        },
      }));
    },
  };
}
