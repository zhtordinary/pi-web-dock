import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  appendWorktreeBinding,
  bindingMatchesWorktreeIdentity,
  createWorktreeAssociationCollector,
  WORKTREE_BINDING_CUSTOM_TYPE,
} = await jiti.import("./worktree-bindings.ts");

function entry(data, timestamp = "2026-01-01T00:00:00.000Z") {
  return { type: "custom", id: `entry-${timestamp}`, parentId: null, timestamp, customType: WORKTREE_BINDING_CUSTOM_TYPE, data };
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reader-binding-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectRoot = join(root, "repo");
  const worktreePath = join(projectRoot, ".worktrees", "task");
  await mkdir(worktreePath, { recursive: true });
  const { dev, ino } = await stat(worktreePath);
  return { projectRoot, worktreePath, worktreeIdentity: { dev, ino } };
}

function evidence(entries, projectRoot, paths) {
  const collector = createWorktreeAssociationCollector({ id: "owner", name: "Owner" }, projectRoot);
  for (const item of entries) collector.add(item);
  return collector.evidence(paths);
}

test("structured bindings require a matching worktree identity", async (t) => {
  const binding = await fixture(t);
  const record = { version: 1, action: "bind", relation: "task-root", ...binding };
  assert.deepEqual(evidence([entry(record)], binding.projectRoot, [binding.worktreePath]).records.map(row => row.relation), ["task-root"]);
  assert.deepEqual(evidence([entry(record)], binding.projectRoot, []).records, []);
  const { worktreeIdentity: _identity, ...unverified } = record;
  assert.deepEqual(evidence([entry(unverified)], binding.projectRoot, [binding.worktreePath]).records, []);
  assert.equal(bindingMatchesWorktreeIdentity(unverified, binding.worktreePath), false);
  const remounted = { ...record, worktreeIdentity: { dev: record.worktreeIdentity.dev + 1, ino: record.worktreeIdentity.ino } };
  assert.equal(bindingMatchesWorktreeIdentity(remounted, binding.worktreePath), false);
  assert.equal(bindingMatchesWorktreeIdentity(remounted, binding.worktreePath, { allowRemountedDevice: true }), true);

  await rename(binding.worktreePath, `${binding.worktreePath}-original`);
  await mkdir(binding.worktreePath);
  assert.equal(bindingMatchesWorktreeIdentity(record, binding.worktreePath), false);
  assert.deepEqual(evidence([entry(record)], binding.projectRoot, [binding.worktreePath]).records, []);
});

test("release removes only its relation and path", async (t) => {
  const binding = await fixture(t);
  const records = evidence([
    entry({ version: 1, action: "bind", relation: "creator", ...binding }, "2026-01-01T00:00:00.000Z"),
    entry({ version: 1, action: "bind", relation: "task-root", ...binding }, "2026-01-01T00:00:01.000Z"),
    entry({ version: 1, action: "release", relation: "creator", projectRoot: binding.projectRoot, worktreePath: binding.worktreePath }, "2026-01-01T00:00:02.000Z"),
  ], binding.projectRoot, [binding.worktreePath]).records;
  assert.deepEqual(records.map(record => record.relation), ["task-root"]);
});

test("append verifies identity and replaces an unverified binding", async (t) => {
  const binding = await fixture(t);
  const { worktreeIdentity: _identity, ...unverified } = binding;
  const entries = [entry({ version: 1, action: "bind", relation: "task-root", ...unverified })];
  const manager = {
    getEntries: () => entries,
    appendCustomEntry(type, data) {
      entries.push(entry(data, "2026-01-01T00:00:01.000Z"));
      assert.equal(type, WORKTREE_BINDING_CUSTOM_TYPE);
      return "new-entry";
    },
  };
  assert.throws(() => appendWorktreeBinding(manager, { relation: "task-root", ...unverified }), /identity/);
  assert.equal(appendWorktreeBinding(manager, { relation: "task-root", ...binding }), true);
  assert.equal(appendWorktreeBinding(manager, { relation: "task-root", ...binding }), false);
  assert.equal(appendWorktreeBinding(manager, { relation: "creator", ...binding }), true);
  assert.equal(entries.length, 3);
});
