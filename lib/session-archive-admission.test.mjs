import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import * as path from "node:path";

const source = await readFile(new URL("./session-archive-admission.ts", import.meta.url), "utf8");
function fixture({ intents = [{ sessionId: "parent" }], parent, sideParent } = {}) {
  let resolveCalls = 0;
  const activeRoot = path.resolve("active");
  const archiveRoot = path.resolve("archive");
  parent ??= path.join(activeRoot, "parent.jsonl");
  const deps = {
    "node:path": path,
    "./activity-peers": { localDeviceId: () => "device-a" },
    "./session-archive": { getPiSessionRoots: () => ({ sessionsDir: activeRoot, archivedSessionsDir: archiveRoot }), listSideSessionFiles: () => [path.join(activeRoot, "side.jsonl")], readSideParentSessionId: () => sideParent, readSessionArchiveMembers: () => new Map([[path.join(activeRoot, "other-project", "native.jsonl"), "native"]]) },
    "./session-archive-intent": { listSessionMoveIntents: () => intents },
    "./session-child-tree": {
      resolvePiSubagentBundleRoot: (file) => file,
      isPiSubagentSessionPath: (root, file) => file.startsWith(root.replace(/\.jsonl$/, "") + path.sep),
    },
    "./session-reader": { resolveSessionPath: async () => { resolveCalls += 1; return parent; } },
  };
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)((name) => { assert.ok(name in deps, name); return deps[name]; }, mod, mod.exports);
  const check = mod.exports.assertArchiveRuntimeAllowed;
  check.resolveCalls = () => resolveCalls;
  check.activeRoot = activeRoot;
  check.archiveRoot = archiveRoot;
  return check;
}

test("pending archive prevents reopening its parent, side or child runtime", async () => {
  const check = fixture();
  const active = check.activeRoot;
  for (const [id, file] of [["parent", path.join(active, "parent.jsonl")], ["child", path.join(active, "parent", "run", "session.jsonl")], ["side", path.join(active, "side.jsonl")], ["side-child", path.join(active, "side", "run", "session.jsonl")], ["native", path.join(active, "other-project", "native.jsonl")]]) {
    await assert.rejects(check(id, file), (error) => error.code === "session_archive_pending");
  }
  await assert.doesNotReject(check("unrelated", path.join(active, "other.jsonl")));
});

test("a persisted manifest or side relation still fences a partially moved bundle", async () => {
  const roots = fixture();
  const manifest = { sourcePath: path.join(roots.activeRoot, "parent.jsonl"), targetPath: path.join(roots.archiveRoot, "parent.jsonl"), members: [{ id: "child" }] };
  const check = fixture({ intents: [{ sessionId: "parent", manifest }] });
  await assert.rejects(check("child", path.join(roots.archiveRoot, "parent", "run", "session.jsonl")), /archive is pending/);
  await assert.rejects(check("late-child", path.join(roots.activeRoot, "parent", "new", "session.jsonl")), /archive is pending/);
  const side = fixture({ parent: null, sideParent: "parent" });
  await assert.rejects(side("side", path.join(side.activeRoot, "side.jsonl")), /archive is pending/);
});

test("without a pending intent the runtime stays available", async () => {
  const check = fixture({ intents: [] });
  await assert.doesNotReject(check("parent", path.join(check.activeRoot, "parent.jsonl")));
});

test("restoring archived history does not scan unrelated active archive intents", async () => {
  const check = fixture({ intents: [{ sessionId: "unrelated" }] });
  await assert.doesNotReject(check("target", path.join(check.archiveRoot, "target.jsonl")));
  assert.equal(check.resolveCalls(), 0);
});
