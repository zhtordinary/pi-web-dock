import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const root = fs.mkdtempSync(join(tmpdir(), "reader-storage-transaction-"));
process.env.PI_WEB_FAVORITES_FILE = join(root, "favorites.json");
const categoriesFile = process.env.PI_WEB_SESSION_CATEGORIES_FILE = join(root, "categories.json");
process.env.PI_WEB_HIDDEN_FILE = join(root, "hidden.json");
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const { setSessionStorage } = await import("./session-storage-state.ts");
const { readFavoriteState } = await import("./favorite-state.ts");
const { readSessionCategoryState } = await import("./session-category-state.ts");
const { readHiddenState, setHidden } = await import("./hidden-state.ts");
const { subscribeActivityEvents } = await import("./activity-events.ts");
const { acquireSessionStorageTransition, sessionStorageTransitionIdle } = await import("../bin/session-lifecycle-lease.cjs");
const target = { deviceId: "fixture", projectKey: root };

test("a second replace failing after rename rolls back both collections without a commit event", t => {
  setHidden("session", "rollback", true);
  setSessionStorage("rollback", "favorites", target);
  setHidden("session", "rollback", true);
  const before = { favorites: readFavoriteState(), categories: readSessionCategoryState(), hidden: readHiddenState() };
  const events = [];
  const unsubscribe = subscribeActivityEvents(event => events.push(event));
  const rename = fs.renameSync;
  let injected = false;
  t.mock.method(fs, "renameSync", (source, to) => {
    rename(source, to);
    if (to === categoriesFile && !injected) {
      injected = true;
      throw new Error("fixture failed after replacement");
    }
  });
  syncBuiltinESMExports();
  t.after(() => { unsubscribe(); t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.throws(() => setSessionStorage("rollback", "completed", target), /fixture failed after replacement/);
  assert.deepEqual({ favorites: readFavoriteState(), categories: readSessionCategoryState(), hidden: readHiddenState() }, before);
  assert.deepEqual(events, []);
});

test("two processes choose one exclusive storage scope for the same session", async () => {
  const moduleUrl = new URL("./session-storage-state.ts", import.meta.url).href;
  const run = scope => promisify(execFile)(process.execPath, ["--input-type=module", "-e",
    `import { setSessionStorage } from ${JSON.stringify(moduleUrl)};
     for (let i = 0; i < 12; ++i) setSessionStorage("shared", ${JSON.stringify(scope)}, ${JSON.stringify(target)});`]);
  await Promise.all([run("favorites"), run("completed")]);
  assert.notEqual(readFavoriteState().sessions.includes("shared"), readSessionCategoryState().completed.includes("shared"));
});

test("the read-only inventory probe refuses an in-flight bundle transition without creating a lock on a cold installation", () => {
  const agent = join(root, "agent");
  assert.equal(sessionStorageTransitionIdle(agent), true);
  assert.equal(fs.existsSync(agent), false);
  const release = acquireSessionStorageTransition(agent);
  try { assert.equal(sessionStorageTransitionIdle(agent), false); }
  finally { release(); }
  assert.equal(sessionStorageTransitionIdle(agent), true);
});
