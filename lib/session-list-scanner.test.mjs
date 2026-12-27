import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");
const { listSessionsIncremental, readSessionScan, readScannedSessionActivityMetadata, resetSessionScanIndexForTests, flushSessionScanIndexForTests } = await jiti.import("./session-list-scanner.ts");
const { listAllSessions, invalidateSessionListCache, readSessionCatalogRows } = await jiti.import("./session-reader.ts");
const timestamp = "2026-01-01T00:00:00.000Z";
const line = (entry) => JSON.stringify(entry) + "\n";
const message = (id, role, content, time = timestamp) => ({
  type: "message", id, parentId: null, timestamp: time, message: { role, content },
});

function fixture(t) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const root = fs.mkdtempSync(join(tmpdir(), "pi-web-scanner-"));
  const dir = join(root, "sessions", "project");
  fs.mkdirSync(dir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = root;
  resetSessionScanIndexForTests();
  invalidateSessionListCache();
  t.after(() => {
    resetSessionScanIndexForTests();
    invalidateSessionListCache();
    globalThis.__piSessionPathCache = undefined;
    globalThis.__piPathToSessionIdCache = undefined;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(id, entries = [], extraHeader = {}) {
    const path = join(dir, `${id}.jsonl`);
    fs.writeFileSync(path, line({ type: "session", version: 3, id, cwd: root, timestamp, ...extraHeader }) + entries.map(line).join(""));
    return path;
  }
  return { root, dir, write, indexPath: join(root, "pi-web-session-index.json") };
}

async function sdkMetadata() {
  return (await SessionManager.listAll()).map((session) => {
    const info = { ...session };
    delete info.allMessagesText;
    return info;
  });
}

test("matches SDK metadata and tie ordering across cache hits, mutations, and restarts", async (t) => {
  const { write, indexPath } = fixture(t);
  const a = write("a", [
    message("a1", "user", [{ type: "image", data: "ignored", mimeType: "image/png" }, { type: "text", text: "first" }, { type: "text", text: "request" }]),
    message("a2", "assistant", [{ type: "text", text: "answer" }]),
    message("a3", "toolResult", [{ type: "text", text: "output" }], "2026-01-03T00:00:00.000Z"),
    { type: "custom", data: "x".repeat(256 * 1024) },
  ]);
  const b = write("b", [message("b1", "user", "forked request")], { parentSession: a, contextSourceSessionId: "source-session" });
  const c = write("c");
  const opened = [];
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (path, ...args) => {
    opened.push(path);
    return createReadStream(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  async function check(label, expectedReads) {
    const expected = await sdkMetadata();
    opened.length = 0;
    const actual = await listSessionsIncremental();
    assert.deepEqual(actual.map(({ contextSourceSessionId: _contextSourceSessionId, ...session }) => session), expected, label);
    assert.deepEqual([...opened].sort(), [...expectedReads].sort(), `${label}: scanned files`);
  }

  await check("cold", [a, b, c]);
  assert.equal((await listSessionsIncremental()).find((session) => session.id === "b")?.contextSourceSessionId, "source-session");
  assert.equal((await listAllSessions({ force: true })).find((session) => session.id === "b")?.contextSourceSessionId, "source-session");
  await check("warm", []);
  if (process.platform !== "win32") assert.equal(fs.statSync(indexPath).mode & 0o777, 0o600);
  resetSessionScanIndexForTests();
  await check("persisted cache", []);

  fs.appendFileSync(a, line({ type: "session_info", name: "  Renamed  " }));
  await check("rename preserves equal-time order", [a]);
  fs.appendFileSync(a, line({ type: "session_info", name: " " }));
  await check("explicit name clear", [a]);
  fs.appendFileSync(b, line(message("b2", "assistant", "new activity", "2026-01-02T00:00:00.000Z")));
  await check("append", [b]);
  write("a", [message("replacement", "user", "rewritten")]);
  await check("whole-file rewrite", [a]);
  const d = write("d", [message("d1", "user", "new session")]);
  fs.rmSync(c);
  await check("create and delete", [d]);

  resetSessionScanIndexForTests();
  fs.appendFileSync(a, line({ type: "session_info", name: "changed while stopped" }));
  fs.rmSync(b);
  await check("restart revalidates changed and deleted files", [a]);
  const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.deepEqual(Object.keys(persisted.entries).sort(), [a, d].sort());
});

test("discovers pi-subagents child transcripts and keeps their lineage", async (t) => {
  const { root, write } = fixture(t);
  const parent = write("parent", [message("p1", "user", "parent request")]);
  const child = join(parent.slice(0, -".jsonl".length), "run-123", "run-0", "session.jsonl");
  fs.mkdirSync(join(parent.slice(0, -".jsonl".length), "run-123", "run-0"), { recursive: true });
  fs.writeFileSync(child, [
    { type: "session", version: 3, id: "child", cwd: root, parentSession: parent, timestamp },
    message("c1", "user", "child request"),
    { type: "message", id: "c2", parentId: "c1", timestamp, message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "child answer" }] } },
  ].map(line).join(""));

  const sessions = await listAllSessions({ force: true });
  const found = sessions.find((session) => session.id === "child");
  assert.ok(found);
  assert.equal(found.path, child);
  assert.equal(found.parentSessionId, "parent");
  assert.deepEqual(found.relation, {
    kind: "subagent",
    parentSessionId: "parent",
    profile: "pi-subagents",
    description: "child request",
    status: "completed",
  });
});

test("discards malformed persisted entries and rebuilds the list from valid session files", async (t) => {
  const { write, indexPath } = fixture(t);
  const a = write("a", [message("a1", "user", "healthy")]);
  write("b", [message("b1", "user", "also healthy")]);
  const expected = await listSessionsIncremental();
  const pristine = fs.readFileSync(indexPath, "utf8");
  const corruptions = [
    ["missing fingerprint", (entry) => { delete entry.fp; }],
    ["null fingerprint", (entry) => { entry.fp = null; }],
    ["string size", (entry) => { entry.fp.size = String(entry.fp.size); }],
    ["negative size", (entry) => { entry.fp.size = -1; }],
    ["invalid mtime", (entry) => { entry.fp.mtimeMs = null; }],
    ["missing metadata", (entry) => { delete entry.info; }],
    ["mismatched path", (entry) => { entry.info.path = "/elsewhere/session.jsonl"; }],
    ["invalid id", (entry) => { entry.info.id = null; }],
    ["invalid cwd", (entry) => { entry.info.cwd = []; }],
    ["invalid first message", (entry) => { entry.info.firstMessage = 1; }],
    ["invalid name", (entry) => { entry.info.name = {}; }],
    ["invalid parent", (entry) => { entry.info.parentSessionPath = []; }],
    ["invalid count", (entry) => { entry.info.messageCount = -1; }],
    ["invalid created", (entry) => { entry.info.created = "not a date"; }],
    ["invalid modified", (entry) => { entry.info.modified = "not a date"; }],
    ["null date", (entry) => { entry.info.created = null; }],
  ];
  for (const [label, corrupt] of corruptions) {
    const index = JSON.parse(pristine);
    corrupt(index.entries[a]);
    fs.writeFileSync(indexPath, JSON.stringify(index));
    resetSessionScanIndexForTests();
    assert.deepEqual(await listSessionsIncremental(), expected, label);
    const sessions = await listAllSessions({ force: true });
    assert.deepEqual(sessions.map((s) => s.id), expected.map((s) => s.id), label);
    resetSessionScanIndexForTests();
    assert.deepEqual(await listSessionsIncremental(), expected, `${label}: repaired cache survives restart`);
  }
  for (const source of ["{", "null", '{"version":2,"entries":{}}', '{"version":1,"entries":[]}', '{"version":1,"entries":{"broken":null}}']) {
    fs.writeFileSync(indexPath, source);
    resetSessionScanIndexForTests();
    assert.deepEqual(await listSessionsIncremental(), expected, source);
  }
});

test("invalidates pre-lineage scanner indexes before serving cached metadata", async (t) => {
  const { write, indexPath } = fixture(t);
  const sessionPath = write("context", [message("c1", "user", "context")], { contextSourceSessionId: "source-session" });
  await listSessionsIncremental();
  const stale = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  delete stale.entries[sessionPath].info.contextSourceSessionId;
  stale.version = 1;
  fs.writeFileSync(indexPath, JSON.stringify(stale));
  resetSessionScanIndexForTests();
  const [session] = await listSessionsIncremental();
  assert.equal(session.contextSourceSessionId, "source-session");
});

test("clears a hot-reloaded v1 global scanner map before using the v2 lineage index", async (t) => {
  const { write, indexPath } = fixture(t);
  const sessionPath = write("context", [message("c1", "user", "context")], { contextSourceSessionId: "source-session" });
  await listSessionsIncremental();
  const persisted = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const staleInfo = { ...persisted.entries[sessionPath].info, firstMessage: "stale", contextSourceSessionId: undefined };
  const staleEntry = { ...persisted.entries[sessionPath], info: staleInfo };
  fs.writeFileSync(indexPath, JSON.stringify({ version: 1, entries: { [sessionPath]: staleEntry } }));
  globalThis.__piWebScanIndex = new Map([[sessionPath, staleEntry]]);
  globalThis.__piWebScanIndexLoaded = true;
  globalThis.__piWebScanIndexFormatVersion = 1;

  const [session] = await listSessionsIncremental();
  assert.equal(session.contextSourceSessionId, "source-session");
  assert.equal(session.firstMessage, "context");
  assert.equal(globalThis.__piWebScanIndexFormatVersion, 2);
});

test("retains SDK handling of partial lines, activity timestamps, and empty sessions", async (t) => {
  const { dir, write } = fixture(t);
  const a = write("a", [
    message("a1", "assistant", "not the first user message"),
    message("a2", "user", []),
    { ...message("a3", "user", "user message"), message: { role: "user", content: "user message", timestamp: Date.parse("2026-01-04T00:00:00.000Z") } },
  ]);
  fs.appendFileSync(a, '{"unfinished":');
  const b = write("b");
  fs.writeFileSync(b, "\nnot json\n" + fs.readFileSync(b, "utf8"));
  fs.writeFileSync(join(dir, "invalid.jsonl"), line(message("invalid", "user", "no header")));
  assert.deepEqual(await listSessionsIncremental(), await sdkMetadata());
});

test("defers changed-file details to a later scan", async (t) => {
  const { write } = fixture(t);
  const sessionPath = write("deferred", [
    message("d1", "user", "deferred request"),
    message("d2", "assistant", "deferred answer"),
  ]);

  // A summary listing reads only the header and stat, so the transcript-derived
  // fields stay empty and the row is marked as pending.
  const summary = await listSessionsIncremental({ deferDetails: true });
  assert.equal(summary.length, 1);
  assert.equal(summary[0].path, sessionPath);
  assert.equal(summary[0].detailsPending, true);
  assert.equal(summary[0].messageCount, 0);
  assert.equal(summary[0].firstMessage, "");
  assert.equal(summary[0].id, "deferred");
  assert.equal(summary[0].cwd, process.env.PI_CODING_AGENT_DIR);

  // The normal listing still hydrates the exact details.
  const detailed = await listSessionsIncremental();
  assert.equal(detailed[0].detailsPending, undefined);
  assert.equal(detailed[0].messageCount, 2);
  assert.equal(detailed[0].firstMessage, "deferred request");
});

test("read-only deferred summaries inspect headers without saving or hydrating history", async (t) => {
  const { root, write, indexPath } = fixture(t);
  const sessionPath = write("readonly-summary", [message("u1", "user", "existing history")]);
  const before = fs.statSync(sessionPath);
  const [summary] = await listSessionsIncremental({ deferDetails: true, readOnly: true });
  assert.equal(summary.id, "readonly-summary");
  assert.equal(summary.detailsPending, true);
  assert.equal(summary.messageCount, 0);
  assert.equal(globalThis.__piWebScanIndex.size, 0);
  assert.equal(fs.existsSync(indexPath), false);
  assert.equal(fs.statSync(sessionPath).mtimeMs, before.mtimeMs);

  const newHeader = { type: "session", version: 3, id: "replaced-summary", cwd: root, timestamp };
  fs.writeFileSync(sessionPath + ".next", line(newHeader) + line(message("u2", "user", "replacement history")));
  fs.renameSync(sessionPath + ".next", sessionPath);
  const [replaced] = await listSessionsIncremental({ deferDetails: true, readOnly: true });
  assert.equal(replaced.id, "replaced-summary");
  assert.equal(replaced.detailsPending, true);
  assert.equal(fs.existsSync(indexPath), false);
  const [full] = await listSessionsIncremental();
  assert.equal(full.detailsPending, undefined);
  assert.equal(full.firstMessage, "replacement history");
});

test("strict read-only summaries refuse an incomplete session inventory", async (t) => {
  const { dir, write } = fixture(t);
  write("valid", [message("v1", "user", "valid")]);
  fs.writeFileSync(join(dir, "invalid.jsonl"), "not a session header\n");
  await assert.rejects(listSessionsIncremental({ deferDetails: true, readOnly: true, requireComplete: true }), /Session inventory is incomplete/);
  assert.equal((await listSessionsIncremental({ deferDetails: true, readOnly: true })).length, 1, "normal listing keeps its existing best-effort behavior");
});

test("an observed plan-state fragment cannot mask a later transcript or bundle change", async (t) => {
  const { dir, write } = fixture(t);
  write("valid");
  const fragment = join(dir, "old-runtime.jsonl");
  const metadata = line({ type: "custom", customType: "plan-mode-state", id: "state01", parentId: "old-leaf", timestamp, data: { enabled: false } });
  fs.writeFileSync(fragment, metadata);
  const options = { deferDetails: true, readOnly: true, requireComplete: true };
  const snapshot = await readSessionScan(options);
  assert.equal(snapshot.identityComplete, true);
  assert.equal(snapshot.hasHeaderlessMetadata, true);
  assert.deepEqual((await listSessionsIncremental(options)).map((row) => row.id), ["valid"]);

  fs.appendFileSync(fragment, line(message("new-line", "user", "unexpected transcript")));
  assert.equal(await snapshot.isCurrent(), false, "a fragment must be reclassified after any change");
  await assert.rejects(listSessionsIncremental(options), /Session inventory is incomplete/);

  fs.writeFileSync(fragment, metadata);
  fs.mkdirSync(join(dir, "old-runtime"));
  await assert.rejects(listSessionsIncremental(options), /Session inventory is incomplete/);
});

test("strict summaries refuse an unreadable child session without changing normal discovery", async (t) => {
  const { write } = fixture(t);
  const parent = write("parent");
  const childDir = join(parent.slice(0, -".jsonl".length), "run-123", "run-0");
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(join(childDir, "session.jsonl"), "not a child session\n");
  await assert.rejects(listSessionsIncremental({ deferDetails: true, readOnly: true, requireComplete: true }));
  assert.equal((await listSessionsIncremental({ deferDetails: true, readOnly: true })).length, 1);
});

test("a summary listing does not downgrade an already-scanned file", async (t) => {
  const { write } = fixture(t);
  write("cached", [message("c1", "user", "cached request")]);

  const detailed = await listSessionsIncremental();
  assert.equal(detailed[0].messageCount, 1);

  // The cached entry is complete, so the summary listing serves it as-is. The
  // scan index is persisted across restarts, so this is the common path: a
  // first paint should not blank details it is already holding.
  const summary = await listSessionsIncremental({ deferDetails: true });
  assert.equal(summary[0].detailsPending, undefined);
  assert.equal(summary[0].messageCount, 1);
  assert.equal(summary[0].firstMessage, "cached request");
  assert.equal((await listSessionsIncremental())[0].messageCount, 1);
});

test("a summary listing defers only the files the index has not scanned", async (t) => {
  const { write } = fixture(t);
  write("cached", [message("c1", "user", "cached request")]);
  assert.equal((await listSessionsIncremental())[0].messageCount, 1);

  // A file the index has never seen has no details to reuse, so it is the one
  // row that comes back pending — the point of the summary mode.
  write("fresh", [message("f1", "user", "fresh request")]);
  const summary = await listSessionsIncremental({ deferDetails: true });
  const byId = Object.fromEntries(summary.map((row) => [row.id, row]));
  assert.equal(byId.cached.detailsPending, undefined);
  assert.equal(byId.cached.messageCount, 1);
  assert.equal(byId.fresh.detailsPending, true);
  assert.equal(byId.fresh.messageCount, 0);
});

test("discovers sessions through project directory symlinks", { skip: process.platform === "win32" && "directory symlink fixture is not verified on Windows" }, async (t) => {
  const { root, dir, write } = fixture(t);
  write("a", [message("a1", "user", "linked")]);
  const external = join(root, "external-project");
  fs.renameSync(dir, external);
  fs.symlinkSync(external, dir, "dir");
  assert.deepEqual(await listSessionsIncremental(), await sdkMetadata());
});


test("scans archived session roots with the same incremental index", async (t) => {
  const { root } = fixture(t);
  const archiveDir = join(root, "archived-sessions", "project");
  fs.mkdirSync(archiveDir, { recursive: true });
  const archivePath = join(archiveDir, "archived.jsonl");
  fs.writeFileSync(archivePath, [
    { type: "session", version: 3, id: "archived", cwd: root, timestamp },
    message("u1", "user", "archived request"),
    message("a1", "assistant", "archived answer"),
  ].map(line).join(""));

  const first = await listSessionsIncremental({ sessionsDir: join(root, "archived-sessions") });
  assert.equal(first.length, 1);
  assert.equal(first[0].id, "archived");
  assert.equal(first[0].messageCount, 2);
  assert.equal(first[0].firstMessage, "archived request");

  const second = await listSessionsIncremental({ sessionsDir: join(root, "archived-sessions") });
  assert.deepEqual(second, first);

  fs.appendFileSync(archivePath, line(message("u2", "user", "follow-up", "2026-01-02T00:00:00.000Z")));
  const refreshed = await listSessionsIncremental({ sessionsDir: join(root, "archived-sessions") });
  assert.equal(refreshed[0].messageCount, 3);
  assert.equal(refreshed[0].modified.toISOString(), "2026-01-02T00:00:00.000Z");
});

test("observe-only cold and changed scans neither persist nor poison the shared index", async (t) => {
  const { write, indexPath } = fixture(t);
  const path = write("observe", [message("o1", "user", "pending analysis is data only")]);
  const [first, concurrent] = await Promise.all([readSessionScan({ readOnly: true }), readSessionScan({ readOnly: true })]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(first, concurrent);
  assert.equal(first.rows[0].messageCount, 1);
  assert.equal(first.activity.get(path)?.lastUserMessage, "pending analysis is data only");
  assert.strictEqual((await readSessionScan({ readOnly: true })).rows[0], first.rows[0]);
  assert.equal(fs.existsSync(indexPath), false);
  assert.equal(globalThis.__piWebScanIndex.size, 0);
  await listSessionsIncremental();
  await new Promise((resolve) => setImmediate(resolve));
  const before = fs.readFileSync(indexPath);
  fs.appendFileSync(path, line(message("o2", "assistant", "new output")));
  assert.equal((await listSessionsIncremental({ readOnly: true }))[0].messageCount, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fs.readFileSync(indexPath), before);
  assert.equal([...globalThis.__piWebScanIndex.values()][0].info.messageCount, 1);
});

test("persists lightweight activity metadata in a separate sidecar without breaking v2 index compatibility", async (t) => {
  const { root, write, indexPath } = fixture(t);
  const activityIndexPath = join(root, "pi-web-session-branch-activity-index.json");
  const askedAt = "2026-01-01T00:01:00.000Z";
  const path = write("activity-meta", [
    { type: "model_change", id: "mc1", parentId: null, timestamp, provider: "openai", modelId: "gpt-4o" },
    { ...message("u1", "user", "Fix archive cold load", askedAt), parentId: "mc1" },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:01:05.000Z", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet", stopReason: "error", content: [{ type: "text", text: "failed" }] } },
    { ...message("u2", "user", "继续", "2026-01-01T00:01:10.000Z"), parentId: "a1" },
    { type: "custom", id: "r1", parentId: "u2", timestamp: "2026-01-01T00:01:15.000Z", customType: "session-recap-title:result", data: { recap: "Diagnosed cold load", title: "Cold load", tasks: [{ title: "Persist metadata", status: "active" }], completedAt: 1700000000000 } },
  ]);

  await listSessionsIncremental();
  const mainIndex = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.equal(mainIndex.version, 2, "main scanner index stays v2 so sibling channels never thrash it");
  assert.equal(mainIndex.entries[path].activity, undefined);
  assert.equal(fs.existsSync(activityIndexPath), true);
  if (process.platform !== "win32") assert.equal(fs.statSync(activityIndexPath).mode & 0o777, 0o600);
  const st1 = fs.statSync(path);
  assert.deepEqual(readScannedSessionActivityMetadata(path, st1), {
    modelName: "anthropic/claude-sonnet",
    lastUserMessage: "Fix archive cold load",
    lastAskedAt: askedAt,
    lastRecap: { recap: "Diagnosed cold load", title: "Cold load", tasks: [{ title: "Persist metadata", status: "active" }], completedAt: 1700000000000 },
    hasErrorTail: false,
  });
  assert.equal(readScannedSessionActivityMetadata(path, { ...st1, size: st1.size + 1 }), undefined, "stale size misses");

  // Cold restart serves both v2 list and sidecar activity metadata without reopening the JSONL file.
  resetSessionScanIndexForTests();
  let opened = 0;
  const createReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (...args) => { opened++; return createReadStream(...args); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await listSessionsIncremental();
  assert.equal(opened, 0);
  assert.equal(readScannedSessionActivityMetadata(path, st1)?.lastUserMessage, "Fix archive cold load");

  // Corrupt sidecar entries are discarded cleanly without affecting v2 listing.
  fs.writeFileSync(activityIndexPath, JSON.stringify({ version: 1, entries: { [path]: { fp: { size: st1.size, mtimeMs: st1.mtimeMs }, activity: { modelName: 123 } } } }));
  resetSessionScanIndexForTests();
  assert.equal(readScannedSessionActivityMetadata(path, st1), undefined);

  // Resuming from a v2-only entry without a matching activity sidecar does not fabricate partial activity metadata.
  fs.appendFileSync(path, line(message("a-only", "assistant", "tail only", "2026-01-01T00:01:30.000Z")));
  await listSessionsIncremental();
  const stPartial = fs.statSync(path);
  assert.equal(readScannedSessionActivityMetadata(path, stPartial), undefined);

  // Rewrite triggers a fresh full scan populating both v2 and sidecar, then incremental append resumes cleanly.
  write("activity-meta", [
    message("u1", "user", "Fix archive cold load", askedAt),
    { type: "custom", id: "r1", parentId: "u1", timestamp: "2026-01-01T00:01:15.000Z", customType: "session-recap-title:result", data: { recap: "Diagnosed cold load", title: "Cold load", tasks: [{ title: "Persist metadata", status: "active" }], completedAt: 1700000000000 } },
  ]);
  await listSessionsIncremental();
  const nextAskedAt = "2026-01-01T00:02:00.000Z";
  fs.appendFileSync(path, [
    { ...message("u3", "user", "Verify resumed metadata", nextAskedAt), parentId: "r1" },
    { type: "message", id: "a2", parentId: "u3", timestamp: "2026-01-01T00:02:05.000Z", message: { role: "assistant", provider: "google", model: "gemini-pro", stopReason: "error", content: [{ type: "text", text: "err" }] } },
  ].map(line).join(""));
  await listSessionsIncremental();
  const st2 = fs.statSync(path);
  assert.deepEqual(readScannedSessionActivityMetadata(path, st2), {
    modelName: "google/gemini-pro",
    lastUserMessage: "Verify resumed metadata",
    lastAskedAt: nextAskedAt,
    lastRecap: { recap: "Diagnosed cold load", title: "Cold load", tasks: [{ title: "Persist metadata", status: "active" }], completedAt: 1700000000000 },
    hasErrorTail: true,
  });
});

test("folds structured bindings and managed creation in the v2 scanner index and resumes a recap append", async (t) => {
  const { root, write, indexPath } = fixture(t);
  const worktree = join(root, "worktree");
  const path = write("bound", [
    { type: "custom", id: "bind", timestamp, customType: "pi-web:worktree-binding", data: { version: 1, action: "bind", relation: "task-root", projectRoot: root, worktreePath: worktree } },
    { type: "custom", id: "begin", timestamp, customType: "pi-web:worktree-creation", data: { version: 1, action: "begin", operationId: "op-1", projectRoot: root, worktreePath: worktree } },
    { type: "custom", id: "settled", timestamp, customType: "pi-web:worktree-creation", data: { version: 1, action: "settled", operationId: "op-1", projectRoot: root, worktreePath: worktree } },
  ]);
  const cold = await readSessionScan();
  const folded = cold.worktreeAssociations.get(path);
  assert.equal(folded?.bindings.length, 1);
  assert.equal(folded?.creations.length, 1);
  flushSessionScanIndexForTests();
  assert.equal(JSON.parse(fs.readFileSync(indexPath, "utf8")).version, 2);

  fs.appendFileSync(path, line({ type: "custom", id: "recap", timestamp, customType: "session-recap-title:result", data: { recap: "append" } }));
  const warm = await readSessionScan();
  assert.equal(warm.worktreeAssociations.get(path)?.bindings[0].data.relation, "task-root");
});

test("a growing in-place rewrite discards the old binding fold", async (t) => {
  const { root, write } = fixture(t);
  const path = write("rewrite", [
    { type: "custom", id: "bind", timestamp, customType: "pi-web:worktree-binding", data: { version: 1, action: "bind", relation: "creator", projectRoot: root, worktreePath: root } },
  ]);
  assert.equal((await readSessionScan()).worktreeAssociations.get(path)?.bindings.length, 1);
  const before = fs.statSync(path);
  fs.writeFileSync(path, line({ type: "session", version: 3, id: "rewrite", cwd: root, timestamp })
    + line({ type: "custom", id: "replacement", timestamp, data: "x".repeat(before.size) }));
  assert.equal(fs.statSync(path).ino, before.ino);
  assert.equal((await readSessionScan()).worktreeAssociations.get(path)?.bindings.length, 0);
});

test("an old v2 entry without the binding fold is fully rescanned before reuse", async (t) => {
  const { write, indexPath } = fixture(t);
  const path = write("legacy", [{ type: "custom", id: "bind", timestamp, customType: "pi-web:worktree-binding", data: { version: 1, action: "bind", relation: "creator", projectRoot: process.env.PI_CODING_AGENT_DIR, worktreePath: process.env.PI_CODING_AGENT_DIR } }]);
  await listSessionsIncremental();
  flushSessionScanIndexForTests();
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  delete index.entries[path].worktree;
  fs.writeFileSync(indexPath, JSON.stringify(index));
  resetSessionScanIndexForTests();
  fs.appendFileSync(path, line({ type: "custom", id: "recap", timestamp, customType: "session-recap-title:result", data: { recap: "repair" } }));
  const scan = await readSessionScan();
  assert.equal(scan.worktreeAssociations.get(path)?.bindings.length, 1);
});

test("moving a session between active, archived and deleted roots follows disk membership", async (t) => {
  const { root, write } = fixture(t);
  const activePath = write("lifecycle", [{ type: "custom", id: "bind", timestamp, customType: "pi-web:worktree-binding", data: { version: 1, action: "bind", relation: "task-root", projectRoot: root, worktreePath: root } }]);
  const active = await readSessionCatalogRows(false, {});
  assert.equal(active.sessions.length, 1);
  const archivedPath = join(root, "archived_sessions", "project", "lifecycle.jsonl");
  fs.mkdirSync(join(root, "archived_sessions", "project"), { recursive: true });
  fs.renameSync(activePath, archivedPath);
  assert.equal((await readSessionCatalogRows(false, {})).sessions.length, 0);
  assert.equal((await readSessionCatalogRows(true, {})).sessions.length, 1);
  fs.mkdirSync(join(root, "sessions", "project"), { recursive: true });
  fs.renameSync(archivedPath, join(root, "sessions", "project", "lifecycle.jsonl"));
  assert.equal((await readSessionCatalogRows(true, {})).sessions.length, 0);
  assert.equal((await readSessionCatalogRows(false, {})).sessions.length, 1);
  const deletedPath = join(root, "deleted_sessions", "project", "lifecycle.jsonl");
  fs.mkdirSync(join(root, "deleted_sessions", "project"), { recursive: true });
  fs.renameSync(join(root, "sessions", "project", "lifecycle.jsonl"), deletedPath);
  assert.equal((await readSessionCatalogRows(false, {})).sessions.length, 0);
  assert.equal((await readSessionCatalogRows(true, {})).sessions.length, 0);
});


test("sidecar caches the unified task flow and ignores historical attempt state across restarts", async (t) => {
  const { root, write } = fixture(t);
  const path = write("pending-dispute", [
    {
      type: "custom",
      id: "r1",
      parentId: null,
      timestamp: "2026-01-01T00:01:00.000Z",
      customType: "session-recap-title:result",
      data: {
        recap: "○ 导出修复\n├─ 1.定位 ✓\n└─ 2.补测试 ⋯",
        title: "导出修复",
        tasks: [
          { id: "t1", title: "定位", status: "completed" },
          { id: "t2", title: "补测试", status: "pending" },
        ],
      },
    },
  ]);

  await listSessionsIncremental();
  fs.appendFileSync(path, line({
    type: "custom",
    id: "att1",
    parentId: "r1",
    timestamp: "2026-01-01T00:02:00.000Z",
    customType: "session-recap-title:attempt",
    data: { stateKey: "s1", disputedTaskIds: ["t1"] },
  }));
  await listSessionsIncremental();
  flushSessionScanIndexForTests();

  const st1 = fs.statSync(path);
  assert.deepEqual(readScannedSessionActivityMetadata(path, st1)?.lastRecap, {
    recap: "○ 导出修复\n├─ 1.定位 ✓\n└─ 2.补测试 ⋯",
    title: "导出修复",
    tasks: [
      { id: "t1", title: "定位", status: "completed" },
      { id: "t2", title: "补测试", status: "pending" },
    ],
  });

  resetSessionScanIndexForTests();
  await listSessionsIncremental();
  assert.deepEqual(readScannedSessionActivityMetadata(path, st1)?.lastRecap?.tasks, [
    { id: "t1", title: "定位", status: "completed" },
    { id: "t2", title: "补测试", status: "pending" },
  ]);
});
