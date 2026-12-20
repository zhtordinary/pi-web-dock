import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const routeSource = await readFile(new URL("./[id]/project/route.ts", import.meta.url), "utf8");
const requestBodySource = await readFile(new URL("../../../lib/request-body.ts", import.meta.url), "utf8");
const securitySource = await readFile(new URL("../../../lib/request-security.ts", import.meta.url), "utf8");

function compile(source, dependencies) {
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled)(name => {
    assert.ok(name in dependencies, name);
    return dependencies[name];
  }, mod, mod.exports);
  return mod.exports;
}

const fsModule = await import("node:fs");
const pathModule = await import("node:path");
const security = compile(securitySource, { "node:net": await import("node:net") });
const requestBody = compile(requestBodySource, {});

function fixture(options = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-reader-project-route-"));
  const agentDir = join(root, "agent");
  const sessionsDir = join(agentDir, "sessions");
  const archivedSessionsDir = join(agentDir, "archived_sessions");
  const deletedSessionsDir = join(agentDir, "deleted_sessions");
  const source = join(sessionsDir, "--source--", "session.jsonl");
  const child = join(sessionsDir, "--other--", "native.jsonl");
  const targetCwd = join(root, "target-project");
  const target = join(sessionsDir, `--${targetCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`, "session.jsonl");
  mkdirSync(dirname(source), { recursive: true });
  mkdirSync(targetCwd, { recursive: true });
  writeFileSync(source, `${JSON.stringify({ type: "session", version: 3, id: "fixture", cwd: "/project-source" })}\n${JSON.stringify({ type: "message", id: "m1", cwd: "/project-source" })}\n`);
  if (options.recentChild) { mkdirSync(dirname(child), { recursive: true }); writeFileSync(child, '{"type":"session","id":"child"}\n'); }

  let moved = false;
  const calls = [];
  let infoReads = 0;
  const sessionArchiveConflict = class extends Error {
    constructor(message) { super(message); this.code = "session_archive_conflict"; }
  };
  const dependencies = {
    "next/server": { NextResponse: { json: (body, init) => Response.json(body, init) } },
    "node:fs": fsModule,
    "node:path": pathModule,
    "@/lib/request-body": requestBody,
    "@/lib/request-security": {
      ...security,
      isApiRequestAllowed: req => security.isApiRequestAllowed(req, ["localhost"]),
    },
    "@/lib/session-archive-admission": { assertArchiveRuntimeAllowed: async () => calls.push("admission") },
    "@/lib/session-reader": {
      attachSessionProjectInfo: async sessions => sessions.map(session => ({ ...session, projectRoot: session.cwd, projectKey: session.cwd })),
      invalidateSessionListCache: () => calls.push("list-cache"),
      publishSessionBundleMove: members => calls.push(["publish", members]),
      readSessionHeader: file => {
        const line = readFileSync(file, "utf8").split("\n", 1)[0];
        return JSON.parse(line);
      },
      readSessionInfoReadOnly: async id => {
        infoReads += 1;
        if (options.postMoveMetadataError && infoReads > 1) throw new Error("Session inventory changed while loading");
        return { id, path: target, cwd: targetCwd, projectRoot: targetCwd, projectKey: targetCwd, created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z", messageCount: 1, firstMessage: "fixture", transient: false };
      },
      resolveSessionPath: async () => options.deleted ? join(deletedSessionsDir, "--source--", "session.jsonl") : source,
      sessionDirectoryForCwd: cwd => join(sessionsDir, `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`),
      SessionPathConflictError: class extends Error {},
    },
    "@/lib/session-archive": {
      getPiSessionRoots: () => ({ agentDir, sessionsDir, archivedSessionsDir, deletedSessionsDir }),
      isSessionFileRecentlyChanged: file => Boolean(options.recent || (options.recentChild && file === child)),
      listSideSessionFiles: () => [],
      movePiSessionFileToPath: (from, to) => {
        calls.push(["move", from, to]);
        mkdirSync(dirname(to), { recursive: true });
        renameSync(from, to);
        moved = true;
        return to;
      },
      readSessionArchiveMembers: file => {
        if (file === source && existsSync(source)) return new Map([[source, "fixture"], ...(options.recentChild ? [[child, "child"]] : [])]);
        if (file === target && existsSync(target)) return new Map([[target, "fixture"]]);
        return new Map();
      },
      readSessionId: () => "fixture",
      readNativeSubagentOwner: () => undefined,
      rewriteSessionCwd: (file, cwd) => {
        calls.push(["cwd", file, cwd]);
        const rows = readFileSync(file, "utf8").trim().split("\n").map(line => ({ ...JSON.parse(line), cwd }));
        writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
        return true;
      },
      SessionArchiveConflictError: sessionArchiveConflict,
    },
    "@/lib/session-child-tree": { resolvePiSubagentBundleRoot: path => options.child ? join(dirname(path), "parent.jsonl") : path },
    "@/lib/rpc-manager": { getRpcSession: () => undefined },
    "@/lib/session-close": { closeIdleSession: async () => { if (options.busy) throw Object.assign(new Error("busy"), { code: "session_busy" }); calls.push("close"); } },
    "@/lib/session-channel-control": { controlSiblingSession: async () => { calls.push("sibling"); return { hadRuntime: false }; } },
    "@/bin/session-lifecycle-lease.cjs": { acquireSessionLifecycleLease: () => () => {}, acquireSessionStorageTransition: () => () => {} },
    "@/lib/state-file-transaction": { acquireStateWriteLock: file => { calls.push(["lock", file]); return () => {}; } },
    "@/lib/activity-events": { emitActivityEvent: event => calls.push(["event", event]) },
    "@/lib/session-caches": { clearSessionCaches: id => calls.push(["clear", id]) },
    "@/lib/subproject-state": { applySubprojectAssignments: sessions => sessions, setSubprojectForSessions: (...args) => calls.push(["subprojects", ...args]) },
    "@/lib/project-identity": { projectIdentityKey: value => value },
    "@/lib/worktree": { resolveProject: async cwd => ({ projectRoot: options.sameProject ? "/same-project" : cwd }) },
    "@/lib/atomic-file": { writePrivateFileAtomicSync: (file, content) => writeFileSync(file, content) },
  };
  const route = compile(routeSource, dependencies);
  const request = new Request("http://localhost/api/sessions/fixture/project", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ targetCwd }),
  });
  return { root, source, target, targetCwd, calls, route: () => route.POST(request, { params: Promise.resolve({ id: "fixture" }) }), cleanup: () => fsModule.rmSync(root, { recursive: true, force: true }), get moved() { return moved; } };
}

test("returns success when post-commit metadata observes an inventory change", async () => {
  const f = fixture({ postMoveMetadataError: true });
  try {
    const response = await f.route();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.path, f.target);
    assert.equal(body.session.path, f.target);
    assert.equal(f.moved, true);
  } finally {
    f.cleanup();
  }
});

test("project migration refuses a recently written cross-project child", async () => {
  const f = fixture({ recentChild: true });
  try {
    const response = await f.route();
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, "session_recently_modified");
    assert.equal(f.moved, false);
    assert.equal(existsSync(f.source), true);
    assert.ok(!f.calls.some(call => Array.isArray(call) && call[0] === "cwd"));
  } finally { f.cleanup(); }
});

test("moves an idle local parent session and publishes the verified new path", async () => {
  const f = fixture();
  try {
    const response = await f.route();
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.cwd, f.targetCwd);
    assert.equal(body.path, f.target);
    assert.equal(body.session.path, f.target);
    assert.equal(f.moved, true);
    assert.equal(existsSync(f.source), false);
    assert.equal(existsSync(f.target), true);
    assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === "cwd"));
    assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === "publish"));
    assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === "subprojects"));
    assert.ok(f.calls.some(call => Array.isArray(call) && call[0] === "event"));
  } finally {
    f.cleanup();
  }
});

for (const [label, options, code] of [
  ["busy sessions", { busy: true }, "session_busy"],
  ["child sessions", { child: true }, "session_child_lifecycle_requires_parent"],
  ["deleted sessions", { deleted: true }, "session_deleted_move_forbidden"],
  ["same projects", { sameProject: true }, "project_same"],
]) {
  test(`rejects ${label} without moving the source`, async () => {
    const f = fixture(options);
    try {
      const response = await f.route();
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, code);
      assert.equal(f.moved, false);
      assert.equal(existsSync(f.source), true);
    } finally {
      f.cleanup();
    }
  });
}
