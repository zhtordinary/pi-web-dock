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
  worktreeFileIdentity,
  sameWorktreeFileIdentity,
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
  const worktreeIdentity = worktreeFileIdentity(await stat(worktreePath, { bigint: true }));
  assert.ok(worktreeIdentity, "the filesystem provides a usable physical identity");
  return { projectRoot, worktreePath, worktreeIdentity };
}

function evidence(entries, projectRoot, paths) {
  const collector = createWorktreeAssociationCollector({ id: "owner", name: "Owner" }, projectRoot);
  for (const item of entries) collector.add(item);
  return collector.evidence(paths);
}

test("worktree identities retain 64-bit inode precision and reject missing identities", () => {
  const original = { dev: 7n, ino: 9007199254740993n };
  const identity = worktreeFileIdentity(original);
  assert.deepEqual(identity, { dev: 7, ino: "9007199254740993" });
  assert.equal(sameWorktreeFileIdentity(original, identity), true);
  assert.equal(sameWorktreeFileIdentity({ ...original, ino: original.ino - 1n }, identity), false);
  assert.equal(sameWorktreeFileIdentity(original, { dev: 7, ino: "09007199254740993" }), false);
  assert.equal(sameWorktreeFileIdentity({ dev: 7n, ino: 42n }, { dev: 7, ino: 42 }), true);
  assert.equal(worktreeFileIdentity({ dev: 7n, ino: 0n }), undefined);
  assert.equal(sameWorktreeFileIdentity({ dev: 7n, ino: 0n }, { dev: 7, ino: 0, birthtimeMs: 123 }), false);
});

test("structured bindings require a matching worktree identity", async (t) => {
  const binding = await fixture(t);
  const record = { version: 1, action: "bind", relation: "task-root", ...binding };
  assert.deepEqual(evidence([entry(record)], binding.projectRoot, [binding.worktreePath]).records.map(row => row.relation), ["task-root"]);
  assert.deepEqual(evidence([entry(record)], binding.projectRoot, []).records, []);
  const { worktreeIdentity: _identity, ...unverified } = record;
  assert.deepEqual(evidence([entry(unverified)], binding.projectRoot, [binding.worktreePath]).records, []);
  assert.equal(bindingMatchesWorktreeIdentity(unverified, binding.worktreePath), false);
  const remounted = { ...record, worktreeIdentity: { dev: String(BigInt(record.worktreeIdentity.dev) + 1n), ino: record.worktreeIdentity.ino } };
  assert.equal(bindingMatchesWorktreeIdentity(remounted, binding.worktreePath), false);
  assert.equal(bindingMatchesWorktreeIdentity(remounted, binding.worktreePath, { allowRemountedDevice: true }), true);

  await rename(binding.worktreePath, `${binding.worktreePath}-original`);
  await mkdir(binding.worktreePath);
  assert.equal(bindingMatchesWorktreeIdentity(record, binding.worktreePath), false);
  assert.deepEqual(evidence([entry(record)], binding.projectRoot, [binding.worktreePath]).records, []);
});

test("legacy zero-inode bindings remain uncertain until a verified rebind", async (t) => {
  const binding = await fixture(t);
  const legacy = { version: 1, action: "bind", relation: "task-root", ...binding,
    worktreeIdentity: { dev: binding.worktreeIdentity.dev, ino: 0, birthtimeMs: 123 } };
  const before = evidence([entry(legacy)], binding.projectRoot, [binding.worktreePath]);
  assert.equal(before.uncertain, true);
  assert.deepEqual(before.records, []);
  const manager = { getEntries: () => [], appendCustomEntry: () => "unexpected" };
  assert.throws(() => appendWorktreeBinding(manager, legacy), /identity/);
  const verified = { ...legacy, worktreeIdentity: binding.worktreeIdentity };
  const after = evidence([entry(legacy), entry(verified, "2026-01-01T00:00:01.000Z")], binding.projectRoot, [binding.worktreePath]);
  assert.equal(after.uncertain, false);
  assert.deepEqual(after.records.map((record) => record.relation), ["task-root"]);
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
