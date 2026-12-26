import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const require = createRequire(import.meta.url);
const promises = require("node:fs/promises");

test("worktree queries use registered paths and keep deletion checks live", async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), "pi-worktree-registration-"));
  const repo = join(root, "repo");
  const other = join(root, "other");
  const agent = join(root, "agent");
  const relevant = join(agent, "sessions", "relevant");
  const unrelated = join(agent, "sessions", "unrelated");
  const linkedProject = join(agent, "sessions", "linked-project");
  const linkedTarget = join(root, "linked-target");
  for (const dir of [repo, other, relevant, unrelated]) fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Fixture"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "fixture@example.invalid"]);
  fs.writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-m", "fixture"]);
  const physicalRepo = fs.realpathSync.native(repo);
  process.env.PI_CODING_AGENT_DIR = agent;
  process.env.PI_WEB_FAVORITES_FILE = join(root, "favorites.json");
  process.env.PI_WEB_SESSION_CATEGORIES_FILE = join(root, "categories.json");
  process.env.PI_WEB_SUBPROJECTS_FILE = join(root, "subprojects.json");
  const entry = (value) => JSON.stringify(value) + "\n";
  const write = (dir, id, cwd) => {
    const path = join(dir, `${id}.jsonl`);
    fs.writeFileSync(path, entry({ type: "session", version: 3, id, cwd, timestamp: "2026-01-01T00:00:00.000Z" })
      + entry({ type: "message", id: `${id}-message`, parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: id } }));
    return path;
  };
  const target = write(relevant, "target", physicalRepo);
  for (let index = 0; index < 80; index++) write(unrelated, `other-${index}`, other);

  let unrelatedStats = 0;
  let failTargetStat = false;
  let failedTargetStats = 0;
  let failWatcher = true;
  let failedWatchers = 0;
  let failLinkedWatcher = false;
  let failedLinkedWatchers = 0;
  const watchListeners = [];
  let blockedPath;
  let gateEnabled = false;
  let notifyStarted;
  let releaseGate;
  let gate;
  let trackedPath;
  let trackedReads = 0;
  const originalStat = promises.stat;
  const originalStream = fs.createReadStream;
  const originalWatch = fs.watch;
  const watchPaths = [];
  t.mock.method(fs, "watch", (path, ...args) => {
    watchPaths.push(path);
    if (path === (process.platform === "win32" ? fs.realpathSync.native(agent) : agent) && failWatcher) {
      failedWatchers++;
      throw Object.assign(new Error("fixture transient watcher failure"), { code: "EIO" });
    }
    if (failLinkedWatcher && args[0]?.recursive === true
      && path === (process.platform === "win32" ? fs.realpathSync.native(linkedTarget) : linkedProject)) {
      failedLinkedWatchers++;
      throw Object.assign(new Error("fixture transient linked watcher failure"), { code: "EIO" });
    }
    const listener = args.at(-1);
    if (typeof listener === "function") watchListeners.push({ path, listener });
    return originalWatch(path, ...args);
  });
  t.mock.method(promises, "stat", async (path, ...args) => {
    if (typeof path === "string" && path.startsWith(`${unrelated}${sep}`)) unrelatedStats++;
    if (path === target && failTargetStat) {
      failedTargetStats++;
      throw Object.assign(new Error("fixture transient stat failure"), { code: "EIO" });
    }
    const result = await originalStat(path, ...args);
    if (path === blockedPath && gateEnabled) {
      gateEnabled = false;
      notifyStarted();
      await gate;
    }
    return result;
  });
  t.mock.method(fs, "createReadStream", (path, ...args) => {
    if (path === trackedPath) trackedReads++;
    return originalStream(path, ...args);
  });
  syncBuiltinESMExports();
  let closeWorktreeAssociationRuntime;
  let resetSessionScanIndexForTests;
  let unsubscribeActivityEvents;
  let subscribeActivityEvents;
  const sessionEvents = [];
  t.after(async () => {
    releaseGate?.();
    await closeWorktreeAssociationRuntime?.();
    unsubscribeActivityEvents?.();
    resetSessionScanIndexForTests?.();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { GET } = await jiti.import("./route.ts");
  ({ closeWorktreeAssociationRuntime } = await jiti.import("@/lib/worktree-association-runtime"));
  ({ subscribeActivityEvents } = await jiti.import("@/lib/activity-events"));
  unsubscribeActivityEvents = subscribeActivityEvents((event) => {
    if (event.kind === "session" && event.sessionId) sessionEvents.push(event.sessionId);
  });
  const scanner = await jiti.import("@/lib/session-list-scanner");
  ({ resetSessionScanIndexForTests } = scanner);
  const response = () => GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1`));
  const read = async () => {
    let paths = [];
    for (let attempt = 0; attempt < 150; attempt++) {
      const result = await response();
      assert.equal(result.status, 200);
      const worktrees = (await result.json()).graph.worktrees;
      paths = worktrees.map((item) => item.path);
      const worktree = worktrees.find((item) => relative(fs.realpathSync.native(item.path), physicalRepo) === "");
      if (worktree) return worktree.associatedSessions;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`registered worktree did not appear: expected ${physicalRepo}, observed ${JSON.stringify(paths)}`);
  };
  assert.equal((await response()).status, 500, "an unavailable watcher fails closed");
  for (let attempt = 0; attempt < 150 && failedWatchers < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(failedWatchers >= 2, "watcher installation must be retried");
  failWatcher = false;
  let status = 500;
  for (let attempt = 0; attempt < 150 && status !== 200; attempt++) {
    status = (await response()).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status, 200, "watcher installation recovers without a new filesystem event");
  if (process.platform === "win32") {
    assert.ok(watchPaths.length > 0);
    assert.ok(watchPaths.every((path) => path === fs.realpathSync.native(path)), "Windows watchers use physical long paths");
  }
  assert.deepEqual((await read()).map((row) => row.id), ["target"]);
  assert.ok(unrelatedStats >= 80, "the probe must observe the initial catalogue scan");
  unrelatedStats = 0;
  assert.deepEqual((await read()).map((row) => row.id), ["target"]);
  assert.deepEqual((await read()).map((row) => row.id), ["target"]);
  assert.equal(unrelatedStats, 0, "opening the panel must not scan unrelated session files");

  const newProject = join(agent, "sessions", "new-project");
  fs.mkdirSync(newProject);
  write(newProject, "new-project-session", physicalRepo);
  let projectRows = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    projectRows = await read();
    if (projectRows.some((row) => row.id === "new-project-session")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(projectRows.some((row) => row.id === "new-project-session"), "a newly created project directory is registered");
  assert.equal(unrelatedStats, 0, "creating a project must not rescan unrelated session files");

  fs.mkdirSync(linkedTarget);
  write(linkedTarget, "linked-owner", physicalRepo);
  failLinkedWatcher = true;
  fs.symlinkSync(linkedTarget, linkedProject, process.platform === "win32" ? "junction" : "dir");
  const sessionsRoot = join(agent, "sessions");
  const rootWatchPath = process.platform === "win32" ? fs.realpathSync.native(sessionsRoot) : sessionsRoot;
  const rootWatcher = watchListeners.find((watcher) => watcher.path === rootWatchPath);
  assert.ok(rootWatcher, "the sessions root is watched");
  rootWatcher.listener("rename", null);
  for (let attempt = 0; attempt < 150 && failedLinkedWatchers < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(failedLinkedWatchers >= 2, "a failed watcher for a new linked project is retried");
  assert.equal((await response()).status, 500, "a missing linked-project watcher fails closed");
  failLinkedWatcher = false;
  status = 500;
  for (let attempt = 0; attempt < 150 && status !== 200; attempt++) {
    status = (await response()).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status, 200, "a linked-project watcher recovers without another filesystem event");
  assert.ok((await read()).some((row) => row.id === "linked-owner"));

  const childDir = join(linkedProject, "linked-owner", "run-123", "run-0");
  fs.mkdirSync(childDir, { recursive: true });
  const child = join(childDir, "session.jsonl");
  fs.writeFileSync(child, entry({ type: "session", version: 3, id: "linked-child", cwd: physicalRepo,
    parentSession: join(linkedProject, "linked-owner.jsonl"), timestamp: "2026-01-01T00:00:00.000Z" }));
  for (let attempt = 0; attempt < 150 && !sessionEvents.includes("linked-child"); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(sessionEvents.includes("linked-child"), "a nested linked-project child is registered");
  sessionEvents.length = 0;
  const identity = fs.statSync(repo, { bigint: true });
  fs.appendFileSync(child, entry({ type: "custom", id: "child-binding", timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:worktree-binding", data: {
    version: 1, action: "bind", relation: "creator", projectRoot: physicalRepo, worktreePath: physicalRepo,
    worktreeIdentity: { dev: String(identity.dev), ino: String(identity.ino) },
  } }));
  for (let attempt = 0; attempt < 150 && !sessionEvents.includes("linked-child"); attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(sessionEvents.includes("linked-child"), "a nested linked-project append updates the association");
  fs.appendFileSync(target, entry({ type: "custom", id: "binding", timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:worktree-binding", data: {
    version: 1, action: "bind", relation: "creator", projectRoot: physicalRepo, worktreePath: physicalRepo,
    worktreeIdentity: { dev: String(identity.dev), ino: String(identity.ino) },
  } }));
  let rows = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    rows = await read();
    if (rows.some((row) => row.id === "target" && row.relations.includes("creator"))) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(rows.some((row) => row.id === "target" && row.relations.includes("creator")), "a binding append updates the existing registration");

  failTargetStat = true;
  fs.appendFileSync(target, entry({ type: "custom", id: "refresh", timestamp: "2026-01-01T00:00:03.000Z" }));
  for (let attempt = 0; attempt < 150 && failedTargetStats < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(failedTargetStats >= 2, "the first update and retry must encounter the simulated failure");
  assert.equal((await response()).status, 500, "an unverified registration fails closed");
  failTargetStat = false;
  status = 500;
  for (let attempt = 0; attempt < 150 && status !== 200; attempt++) {
    status = (await response()).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status, 200, "registration recovers after repeated transient file errors without another filesystem event");

  const duplicate = join(relevant, "duplicate.jsonl");
  fs.copyFileSync(target, duplicate);
  status = 200;
  for (let attempt = 0; attempt < 100 && status !== 500; attempt++) {
    status = (await response()).status;
    if (status !== 500) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status, 500, "duplicate session identities must fail closed");
  const basic = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}`));
  assert.equal(basic.status, 200, "a worktree listing does not depend on association registration");
  assert.equal((await basic.json()).associatedSessions, undefined);
  fs.unlinkSync(duplicate);
  for (let attempt = 0; attempt < 100 && status !== 200; attempt++) {
    status = (await response()).status;
    if (status !== 200) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(status, 200, "removing the duplicate restores the registered view");

  const added = write(relevant, "added", physicalRepo);
  rows = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    rows = await read();
    if (rows.some((row) => row.id === "added")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(rows.some((row) => row.id === "added"), "a created session is registered without opening a catalogue");
  sessionEvents.length = 0;
  const replacement = write(root, "replacement", physicalRepo);
  fs.renameSync(replacement, target);
  for (let attempt = 0; attempt < 100 && (!sessionEvents.includes("target") || !sessionEvents.includes("replacement")); attempt++) {
    await read();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await read()).some((row) => row.id === "target"), false, "a replaced file cannot keep the old session's association");
  assert.ok(sessionEvents.includes("target"), "replacement emits an activity event for the removed session");
  assert.ok(sessionEvents.includes("replacement"), "replacement emits an activity event for the new session");
  sessionEvents.length = 0;
  fs.unlinkSync(added);
  for (let attempt = 0; attempt < 100 && !sessionEvents.includes("added"); attempt++) {
    await read();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await read()).some((row) => row.id === "added"), false, "a deleted file is excluded immediately");
  assert.ok(sessionEvents.includes("added"), "deletion emits an activity event for the removed session");

  // Pause an older full inventory after its stat, then register a newer rewrite.
  const scratch = join(root, "scratch", "project");
  fs.mkdirSync(scratch, { recursive: true });
  const race = write(scratch, "race", physicalRepo);
  const header = entry({ type: "session", version: 3, id: "race", cwd: physicalRepo, timestamp: "2026-01-01T00:00:00.000Z" });
  const binding = (relation) => entry({ type: "custom", id: relation, timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:worktree-binding", data: {
    version: 1, action: "bind", relation, projectRoot: physicalRepo, worktreePath: physicalRepo,
  } });
  fs.appendFileSync(race, binding("creator") + entry({ type: "custom", data: "x".repeat(2048) }));
  trackedPath = race;
  const scan = () => scanner.readSessionScan({ sessionsDir: join(root, "scratch") });
  await scan();
  assert.ok(trackedReads > 0, "the probe must observe the initial file scan");
  fs.writeFileSync(race, header + binding("creator"));
  blockedPath = race;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  gate = new Promise((resolve) => { releaseGate = resolve; });
  gateEnabled = true;
  const bounded = (promise, label) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 3000);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
  const older = scan();
  try {
    await bounded(started, "the older scan");
    fs.writeFileSync(race, header + binding("task-root"));
    assert.equal((await bounded(scanner.refreshScannedSession(race), "the incremental update")).worktree.bindings[0].data.relation, "task-root");
  } finally {
    releaseGate();
    await bounded(older, "the older scan to finish");
  }
  trackedReads = 0;
  assert.equal((await scan()).worktreeAssociations.get(race)?.bindings[0].data.relation, "task-root");
  assert.equal(trackedReads, 0, "the older scan must not replace the registered fingerprint");

  const previousFailures = failedTargetStats;
  failTargetStat = true;
  const beforeClosePath = `${target}.before-close`;
  fs.renameSync(target, beforeClosePath);
  fs.renameSync(beforeClosePath, target);
  fs.appendFileSync(target, entry({ type: "custom", id: "before-close", timestamp: "2026-01-01T00:00:04.000Z" }));
  // Exercise the same watcher callback directly; VM inotify delivery is not deterministic under the full suite.
  for (const { listener } of watchListeners) listener("change", target);
  // shortcut: allow the exponential retry backoff to complete on slow VM filesystems; keep the close assertion bounded.
  for (let attempt = 0; attempt < 600 && failedTargetStats === previousFailures; attempt++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(failedTargetStats > previousFailures);
  await closeWorktreeAssociationRuntime();
  const failuresAtClose = failedTargetStats;
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(failedTargetStats, failuresAtClose, "closing the runtime stops retry work");
});
