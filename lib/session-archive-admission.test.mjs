import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import * as path from "node:path";

const source = await readFile(new URL("./session-archive-admission.ts", import.meta.url), "utf8");
function fixture({ intents = [{ sessionId: "parent" }], parent = "/active/parent.jsonl", sideParent } = {}) {
  let resolveCalls = 0;
  const deps = {
    "node:path": path,
    "./activity-peers": { localDeviceId: () => "device-a" },
    "./session-archive": { getPiSessionRoots: () => ({ sessionsDir: "/active", archivedSessionsDir: "/archive" }), listSideSessionFiles: () => ["/active/side.jsonl"], readSideParentSessionId: () => sideParent },
    "./session-archive-intent": { listArchiveIntents: () => intents },
    "./session-child-tree": {
      resolvePiSubagentBundleRoot: (file) => file,
      isPiSubagentSessionPath: (root, file) => file.startsWith(root.replace(/\.jsonl$/, "") + "/"),
    },
    "./session-reader": { resolveSessionPath: async () => { resolveCalls += 1; return parent; } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  const check = mod.exports.assertArchiveRuntimeAllowed;
  check.resolveCalls = () => resolveCalls;
  return check;
}

test("pending archive prevents reopening its parent, side or child runtime", async () => {
  const check = fixture();
  for (const [id, file] of [["parent", "/active/parent.jsonl"], ["child", "/active/parent/run/session.jsonl"], ["side", "/active/side.jsonl"], ["side-child", "/active/side/run/session.jsonl"]]) {
    await assert.rejects(check(id, file), (error) => error.code === "session_archive_pending");
  }
  await assert.doesNotReject(check("unrelated", "/active/other.jsonl"));
});

test("a persisted manifest or side relation still fences a partially moved bundle", async () => {
  const manifest = { sourcePath: "/active/parent.jsonl", targetPath: "/archive/parent.jsonl", members: [{ id: "child" }] };
  const check = fixture({ intents: [{ sessionId: "parent", manifest }] });
  await assert.rejects(check("child", "/archive/parent/run/session.jsonl"), /archive is pending/);
  await assert.rejects(check("late-child", "/active/parent/new/session.jsonl"), /archive is pending/);
  const side = fixture({ parent: null, sideParent: "parent" });
  await assert.rejects(side("side", "/active/side.jsonl"), /archive is pending/);
});

test("without a pending intent the runtime stays available", async () => {
  await assert.doesNotReject(fixture({ intents: [] })("parent", "/active/parent.jsonl"));
});

test("restoring archived history does not scan unrelated active archive intents", async () => {
  const check = fixture({ intents: [{ sessionId: "unrelated" }] });
  await assert.doesNotReject(check("target", "/archive/target.jsonl"));
  assert.equal(check.resolveCalls(), 0);
});
