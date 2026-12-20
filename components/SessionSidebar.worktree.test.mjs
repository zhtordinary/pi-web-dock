import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const { newSessionCwdOf, newSessionCwdIsGone } = await createJiti(import.meta.url).import("../lib/new-session-context.ts");
const source = await readFile(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");

test("new sessions resolve removed worktrees to a usable project root", () => {
  assert.equal(newSessionCwdOf("/repo/task", "/repo/task", "/repo"), "/repo");
  assert.equal(newSessionCwdIsGone("/repo/task", "/repo/task", "/repo"), false);
  assert.equal(newSessionCwdOf("/gone", "/gone", null), "/gone");
  assert.equal(newSessionCwdIsGone("/gone", "/gone", null), true);
  assert.equal(newSessionCwdIsGone("/repo", "/old", "/repo"), false);
  assert.equal(newSessionCwdIsGone(null, null, null), false);
});

test("uses the server-resolved current worktree identity", () => {
  assert.match(source, /currentWorktreePath: string \| null/);
  assert.match(
    source,
    /const currentWorktree =[\s\S]*?worktreeState\.currentWorktreePath[\s\S]*?worktree\.path === worktreeState\.currentWorktreePath/,
  );
  assert.doesNotMatch(source, /const isCurrent = wt\.path === selectedCwd/);
});

test("offers deletion for linked worktrees from the switcher", () => {
  assert.match(source, /method: "DELETE"/);
  assert.match(source, /!wt\.isMain/);
  assert.match(source, /worktreeBuckets\.deleteWorktree/);
});
