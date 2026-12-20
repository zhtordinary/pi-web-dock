import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const exec = promisify(execFile);
const jiti = createJiti(import.meta.url, { fsCache: false });
const { createManagedWorktree } = await jiti.import("./worktree-managed.ts");
const { createWorktreeCreateExtension } = await jiti.import("./worktree-create-extension.ts");
const { createWorktreeAssociationCollector } = await jiti.import("./worktree-bindings.ts");

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "reader-managed-worktree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, "repo"), sessions = join(root, "sessions");
  await mkdir(repo); await mkdir(sessions);
  const git = async (...args) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Reader Test");
  await writeFile(join(repo, ".gitignore"), "/.worktrees/\n");
  await git("add", ".gitignore"); await git("commit", "-qm", "initial");
  const manager = SessionManager.create(repo, sessions);
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "create" }], timestamp: Date.now() });
  const evidence = (paths) => {
    const collector = createWorktreeAssociationCollector({ id: manager.getSessionId() }, repo);
    for (const entry of manager.getEntries()) collector.add(entry);
    const { records, uncertain } = collector.evidence(paths);
    return { records, uncertain };
  };
  return { repo, manager, evidence, git };
}

test("managed creation records durable, idempotent creator evidence after Git succeeds", async (t) => {
  const { repo, manager, evidence } = await fixture(t);
  const [first, second] = await Promise.all([
    createManagedWorktree(repo, "task-one", manager, () => true),
    createManagedWorktree(repo, "task-two", manager, () => true),
  ]);
  const result = evidence([first.path, second.path]);
  assert.equal(result.uncertain, false);
  assert.deepEqual(result.records.map((record) => record.worktreePath).sort(), [first.path, second.path].sort());
  assert.ok(result.records.every((record) => record.relation === "creator"));
  const transcript = await readFile(manager.getSessionFile(), "utf8");
  assert.equal((transcript.match(/pi-web:worktree-creation/g) ?? []).length, 4);
  assert.equal((transcript.match(/pi-web:worktree-binding/g) ?? []).length, 2);
  await assert.rejects(createManagedWorktree(repo, "task-one", manager, () => true), /already exists/);
  assert.equal(evidence([first.path, second.path]).records.length, 2);
});

test("a recreated directory at the same path does not inherit the old creator", async (t) => {
  const { repo, manager, evidence } = await fixture(t);
  const created = await createManagedWorktree(repo, "reused", manager, () => true);
  assert.equal(evidence([created.path]).records.length, 1);
  await rename(created.path, `${created.path}-original`);
  assert.deepEqual(evidence([created.path]), { records: [], uncertain: true });
  await mkdir(created.path);
  assert.deepEqual(evidence([created.path]), { records: [], uncertain: false });
});

test("a new branch may start at an explicit verified commit", async (t) => {
  const { repo, manager, git } = await fixture(t);
  const initial = (await git("rev-parse", "HEAD")).stdout.trim();
  await writeFile(join(repo, "new.txt"), "new\n");
  await git("add", "new.txt"); await git("commit", "-qm", "new commit");
  const result = await createManagedWorktree(repo, "based", manager, () => true, undefined, initial);
  assert.equal((await exec("git", ["-C", result.path, "rev-parse", "HEAD"])).stdout.trim(), initial);
  await assert.rejects(createManagedWorktree(repo, "another", manager, () => true, undefined, "--help"), /Invalid base/);
  await assert.rejects(createManagedWorktree(repo, "based", manager, () => true, undefined, initial));
});

test("failed Git creation settles only after registration and directory absence are verified", async (t) => {
  const { repo, manager, evidence } = await fixture(t);
  const target = join(repo, ".worktrees", "bad..ref");
  await assert.rejects(createManagedWorktree(repo, "bad..ref", manager, () => true));
  assert.deepEqual(evidence([target]), { records: [], uncertain: false });
});

test("a changed session after Git succeeds leaves the outcome unknown", async (t) => {
  const { repo, manager, evidence } = await fixture(t);
  let checks = 0;
  const target = join(repo, ".worktrees", "changed-session");
  await assert.rejects(createManagedWorktree(repo, "changed-session", manager, () => ++checks === 1), /inspect/);
  assert.deepEqual(evidence([target]), { records: [], uncertain: true });
});

test("cancellation before Git starts does not create a binding or an intent", async (t) => {
  const { repo, manager, evidence } = await fixture(t);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(createManagedWorktree(repo, "cancelled", manager, () => true, controller.signal), /cancelled/);
  assert.deepEqual(evidence([join(repo, ".worktrees", "cancelled")]), { records: [], uncertain: false });
});

test("tool refuses a missing owner and a session without an active shell", async () => {
  let tool;
  const manager = { getSessionId: () => "owner" };
  const owner = { cwd: "/unused", inner: { sessionManager: manager, getActiveToolNames: () => ["read"] }, isAlive: () => true };
  createWorktreeCreateExtension(() => owner).factory({ registerTool(value) { tool = value; } });
  await assert.rejects(tool.execute("id", { branch: "task" }, undefined, undefined, { sessionManager: manager }), /shell tool/);
  await assert.rejects(tool.execute("id", { branch: "task" }, undefined, undefined, { sessionManager: { getSessionId: () => "owner" } }), /identity/);
});
