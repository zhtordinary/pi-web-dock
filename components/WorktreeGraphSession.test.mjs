import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { fsCache: false, jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { compactAssociationRelation, mergeAssociatedWorktreeSessions, preferredWorktreePath } = await jiti.import("./WorktreeGraphOverlay.tsx");
const graphSource = await readFile(new URL("./WorktreeGraphOverlay.tsx", import.meta.url), "utf8");
const shellSource = await readFile(new URL("./app-shell-worktree.tsx", import.meta.url), "utf8");

const session = (id, cwd = "/repo/.worktrees/task", extra = {}) => ({
  id, path: `/sessions/${id}.jsonl`, cwd, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: id, ...extra,
});
const associated = (id, relation = "cwd", extra = {}) => ({ id, title: id, session: session(id), relations: [relation], sources: [relation === "cwd" ? "cwd" : "structured"], status: extra.archived ? "archived" : "completed", archived: extra.archived === true, ...extra });

 test("preferred worktree uses the current cwd, navigation memory, and structured projection", () => {
  const worktrees = [
    { path: "/repo", isMain: true, associatedSessions: [] },
    { path: "/repo/.worktrees/task", isMain: false, associatedSessions: [associated("owner", "creator")] },
  ];
  assert.equal(preferredWorktreePath(worktrees, "/repo", "owner"), "/repo/.worktrees/task");
  assert.equal(preferredWorktreePath(worktrees, "/repo", "owner", "/repo"), "/repo");
  assert.equal(preferredWorktreePath(worktrees, "/repo/.worktrees/task/src", "missing"), "/repo/.worktrees/task");
});

test("graph-provided associations render ordinary, child, and archived sessions without a second discovery request", () => {
  const rows = [
    associated("owner", "cwd"),
    associated("archived", "task-root", { archived: true }),
  ];
  const result = mergeAssociatedWorktreeSessions("/repo/.worktrees/task", rows);
  assert.deepEqual(result.map((item) => [item.id, item.archived]), [["owner", false], ["archived", true]]);
  assert.equal(compactAssociationRelation(["child-cwd"]), "child");
  assert.doesNotMatch(graphSource, /session-runs\\?scope=local/);
  assert.doesNotMatch(graphSource, new RegExp(["creation", "History"].join("")));
  assert.match(graphSource, /item\.category/);
  assert.match(graphSource, /onOpenSession\(item, selectedWorktree\.path\)/);
  assert.match(graphSource, /associatedSessions/);
  assert.match(shellSource, /worktreeBinding/);
});
