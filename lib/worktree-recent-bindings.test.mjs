import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const { readRecentManagedBindings } = await createJiti(import.meta.url, { fsCache: false }).import("./worktree-recent-bindings.ts");
const stamp = "2026-01-01T00:00:00.000Z";
const line = (entry) => JSON.stringify(entry) + "\n";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "reader-recent-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "session.jsonl"), linked = join(root, "linked");
  const session = { id: "session", path, cwd: root, created: stamp, name: "Owner" };
  const header = line({ type: "session", id: session.id, cwd: root, timestamp: stamp });
  const filler = line({ type: "message", timestamp: stamp, message: { role: "user", content: "x".repeat(80 * 1024) } });
  const event = (action) => line({ type: "custom", timestamp: stamp, customType: "pi-web:worktree-creation", data: { version: 1, action, operationId: "op", projectRoot: root, worktreePath: linked } });
  const binding = (action) => line({ type: "custom", timestamp: stamp, customType: "pi-web:worktree-binding", data: { version: 1, action, relation: "creator", projectRoot: root, worktreePath: linked } });
  const read = (value = session, paths = [linked]) => readRecentManagedBindings(value, root, paths);
  return { root, path, linked, session, header, filler, event, binding, read };
}

test("a complete managed transaction at the tail proves a positive creator without reading the old body", (t) => {
  const f = fixture(t);
  writeFileSync(f.path, f.header + f.filler + f.event("begin") + f.binding("bind") + f.event("settled"));
  assert.deepEqual(f.read().map((record) => [record.sessionId, record.worktreePath, record.relation]), [[f.session.id, f.linked, "creator"]]);
  assert.deepEqual(f.read(f.session, []), []);
  assert.deepEqual(f.read({ ...f.session, id: "wrong" }), []);
  appendFileSync(f.path, f.binding("release"));
  assert.deepEqual(f.read(), [], "a later release wins");
});

test("unfinished, incomplete, or damaged tails never prove a creator", (t) => {
  const f = fixture(t);
  writeFileSync(f.path, f.header + f.filler + f.event("begin") + f.binding("bind"));
  assert.deepEqual(f.read(), []);
  appendFileSync(f.path, f.event("settled") + "{bad json}\n");
  assert.deepEqual(f.read(), []);
  writeFileSync(f.path, f.header + f.filler + f.event("begin") + f.binding("bind") + f.event("settled").trimEnd());
  assert.deepEqual(f.read(), []);
  writeFileSync(f.path, f.header + f.filler + f.binding("bind") + f.event("settled"));
  assert.deepEqual(f.read(), [], "a matching begin is required");
});
