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
const suiteRoot = fs.mkdtempSync(join(tmpdir(), "pi-worktree-registration-suite-"));
let retainSuite = false;
test.after(() => { if (!retainSuite) fs.rmSync(suiteRoot, { recursive: true, force: true }); });
fs.writeFileSync(join(suiteRoot, "gitconfig"), "");

function isolateFixtureEnvironment(root) {
  const previous = process.env;
  process.env = {
    PATH: previous.PATH ?? "",
    ...(process.platform === "win32" ? { SystemRoot: previous.SystemRoot ?? previous.SYSTEMROOT ?? "C:\\Windows" } : {}),
    HOME: suiteRoot, USERPROFILE: suiteRoot, XDG_CONFIG_HOME: join(suiteRoot, "config"),
    TMPDIR: root, TMP: root, TEMP: root, GIT_CONFIG_GLOBAL: join(suiteRoot, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
    PI_CODING_AGENT_DIR: join(root, "agent"), PI_WEB_HIDDEN_FILE: join(suiteRoot, "hidden.json"),
    PI_WEB_FAVORITES_FILE: join(suiteRoot, "favorites.json"), PI_WEB_SESSION_CATEGORIES_FILE: join(suiteRoot, "categories.json"),
    PI_WEB_SUBPROJECTS_FILE: join(suiteRoot, "subprojects.json"), PI_WEB_SESSION_ACTIVITY_FILE: join(suiteRoot, "activity.json"),
    PI_WEB_SESSION_ACTIVITY_CONFIG_FILE: join(suiteRoot, "activity-config.json"),
    PI_WEB_SESSION_ACTIVITY_CONFIG: JSON.stringify({ device: { id: "worktree-fixture", name: "Fixture" }, peers: [] }),
    PI_WEB_DEVICE_ID: "worktree-fixture", PI_WEB_LIVE_EVENT_STATE_ROOT: join(suiteRoot, "live-events"),
    PI_WEB_CONTROL_RECEIPT_ROOT: join(suiteRoot, "control-receipts"), PI_WEB_SESSION_WAIT_STATE_ROOT: join(suiteRoot, "session-waits"),
  };
  return () => { process.env = previous; };
}

async function assertSuiteStatePaths(jiti) {
  const { HIDDEN_FILE } = await jiti.import("@/lib/hidden-state");
  const { FAVORITES_FILE, SESSION_CATEGORIES_FILE } = await jiti.import("@/lib/session-storage-files");
  assert.equal(HIDDEN_FILE, join(suiteRoot, "hidden.json"));
  assert.equal(FAVORITES_FILE, join(suiteRoot, "favorites.json"));
  assert.equal(SESSION_CATEGORIES_FILE, join(suiteRoot, "categories.json"));
}

test("fixture Git environment excludes inherited repository and config overrides", (t) => {
  const root = fs.mkdtempSync(join(suiteRoot, "git-env-"));
  const previous = process.env;
  let restoreEnvironment;
  t.after(() => {
    restoreEnvironment?.();
    process.env = previous;
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { retainSuite = true; throw error; }
  });
  const hostileGitDir = join(root, "hostile.git"), hostileConfig = join(root, "hostile.gitconfig");
  fs.writeFileSync(hostileConfig, "[user]\n\tname = hostile-fixture\n");
  process.env = { PATH: previous.PATH ?? "", ...(process.platform === "win32" ? { SystemRoot: previous.SystemRoot ?? previous.SYSTEMROOT ?? "C:\\Windows" } : {}),
    GIT_DIR: hostileGitDir, GIT_CONFIG_GLOBAL: hostileConfig, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "hostile-fixture" };
  restoreEnvironment = isolateFixtureEnvironment(root);
  assert.equal(process.env.GIT_DIR, undefined);
  assert.equal(process.env.GIT_CONFIG_COUNT, undefined);
  assert.equal(process.env.GIT_CONFIG_GLOBAL, join(suiteRoot, "gitconfig"));
  const repo = join(root, "repo");
  execFileSync("git", ["init", "--quiet", repo]);
  assert.equal(fs.existsSync(join(repo, ".git")), true);
  assert.equal(fs.existsSync(hostileGitDir), false);
  assert.equal(execFileSync("git", ["config", "--global", "--list"], { encoding: "utf8" }).trim(), "");
});

test("worktree queries use registered paths and keep deletion checks live", async (t) => {
  const root = fs.mkdtempSync(join(suiteRoot, "registration-"));
  const restoreEnvironment = isolateFixtureEnvironment(root);
  let watchFixtureOpen = true;
  let releaseGate, closeWorktreeAssociationRuntime, resetSessionScanIndexForTests, unsubscribeActivityEvents, subscribeActivityEvents;
  t.after(async () => {
    releaseGate?.();
    try {
      await closeWorktreeAssociationRuntime?.();
      unsubscribeActivityEvents?.();
      resetSessionScanIndexForTests?.();
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      retainSuite = true;
      throw error;
    } finally {
      watchFixtureOpen = false;
      t.mock.restoreAll();
      syncBuiltinESMExports();
      restoreEnvironment();
    }
  });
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
  let forwardWatchEvents = true;
  const watchListeners = [];
  let blockedPath;
  let gateEnabled = false;
  let notifyStarted;
  let gate;
  let trackedPath;
  let trackedReads = 0;
  const originalStat = promises.stat;
  const originalStream = fs.createReadStream;
  const originalWatch = fs.watch;
  const watchPaths = [];
  t.mock.method(fs, "watch", (path, ...args) => {
    // Jiti can retain this callback after mock restoration; don't touch the removed fixture.
    if (!watchFixtureOpen) return originalWatch(path, ...args);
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
    if (typeof listener === "function") {
      watchListeners.push({ path, listener });
      args[args.length - 1] = (...event) => { if (forwardWatchEvents) listener(...event); };
    }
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
  const sessionEvents = [];
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { GET } = await jiti.import("./route.ts");
  await assertSuiteStatePaths(jiti);
  const associationRuntime = await jiti.import("@/lib/worktree-association-runtime");
  ({ closeWorktreeAssociationRuntime } = associationRuntime);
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
  const runtime = associationRuntime.initializeWorktreeAssociationRuntime();
  const sessionsRoot = join(agent, "sessions");
  const rootWatchPath = process.platform === "win32" ? fs.realpathSync.native(sessionsRoot) : sessionsRoot;
  const rootWatcher = watchListeners.find((watcher) => watcher.path === rootWatchPath);
  assert.ok(rootWatcher, "the sessions root is watched");

  // Isolate known filenames from unrelated real OS notifications; integration resumes below.
  forwardWatchEvents = false;
  await runtime.pending;
  unrelatedStats = 0;
  assert.deepEqual((await read()).map((row) => row.id), ["target"]);
  assert.deepEqual((await read()).map((row) => row.id), ["target"]);
  assert.equal(unrelatedStats, 0, "opening the panel must not scan unrelated session files");
  for (const [name, filename] of [["named-string", "named-string"], ["named-buffer", Buffer.from("named-buffer")]]) {
    const project = join(sessionsRoot, name);
    fs.mkdirSync(project);
    write(project, `${name}-session`, physicalRepo);
    rootWatcher.listener("rename", filename);
    await runtime.pending;
    assert.ok((await read()).some((row) => row.id === `${name}-session`), "a named project event registers its session");
  }
  assert.equal(unrelatedStats, 0, "named project events must not rescan unrelated session files");

  const identity = fs.statSync(repo, { bigint: true });
  fs.appendFileSync(target, entry({ type: "custom", id: "unknown-change-binding", timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:worktree-binding", data: {
    version: 1, action: "bind", relation: "task-root", projectRoot: physicalRepo, worktreePath: physicalRepo,
    worktreeIdentity: { dev: String(identity.dev), ino: String(identity.ino) },
  } }));
  rootWatcher.listener("rename", null);
  await runtime.pending;
  assert.ok(unrelatedStats >= 80, "an unnamed event requires a full safety reconciliation");
  assert.ok((await read()).some((row) => row.id === "target" && row.relations.includes("task-root")), "the unnamed event recovers a missed binding update");
  forwardWatchEvents = true;

  fs.mkdirSync(linkedTarget);
  write(linkedTarget, "linked-owner", physicalRepo);
  failLinkedWatcher = true;
  fs.symlinkSync(linkedTarget, linkedProject, process.platform === "win32" ? "junction" : "dir");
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

test("a real watcher registers a new project in a fresh inventory", async (t) => {
  const root = fs.mkdtempSync(join(suiteRoot, "watch-integration-"));
  const restoreEnvironment = isolateFixtureEnvironment(root);
  let closeRuntime, resetIndex;
  t.after(async () => {
    try {
      await closeRuntime?.();
      resetIndex?.();
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      retainSuite = true;
      throw error;
    } finally {
      restoreEnvironment();
    }
  });
  const repo = join(root, "repo"), agent = join(root, "agent"), sessionsRoot = join(agent, "sessions");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(sessionsRoot, { recursive: true });
  execFileSync("git", ["init", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Fixture"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "fixture@example.invalid"]);
  fs.writeFileSync(join(repo, "README.md"), "fixture\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-m", "fixture"]);
  const physicalRepo = fs.realpathSync.native(repo);
  const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
  const { GET } = await jiti.import("./route.ts");
  await assertSuiteStatePaths(jiti);
  const runtimeModule = await jiti.import("@/lib/worktree-association-runtime");
  ({ closeWorktreeAssociationRuntime: closeRuntime } = runtimeModule);
  ({ resetSessionScanIndexForTests: resetIndex } = await jiti.import("@/lib/session-list-scanner"));
  const response = () => GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1`));
  const initial = await response();
  assert.equal(initial.status, 200, initial.ok ? undefined : `watcher startup: ${await initial.text()}`);
  await runtimeModule.initializeWorktreeAssociationRuntime().pending;

  const project = join(sessionsRoot, "new-project");
  fs.mkdirSync(project);
  fs.writeFileSync(join(project, "real-watcher.jsonl"), `${JSON.stringify({ type: "session", version: 3, id: "real-watcher", cwd: physicalRepo, timestamp: "2026-01-01T00:00:00.000Z" })}\n${JSON.stringify({ type: "message", id: "message", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "fixture" } })}\n`);
  let found = false;
  for (let attempt = 0; attempt < 150 && !found; attempt++) {
    const result = await response();
    assert.ok(result.status === 200 || result.status === 500);
    if (result.status === 200) {
      const worktrees = (await result.json()).graph.worktrees;
      const worktree = worktrees.find((item) => relative(fs.realpathSync.native(item.path), physicalRepo) === "");
      found = Boolean(worktree?.associatedSessions.some((row) => row.id === "real-watcher"));
    }
    if (!found) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(found, "the real watcher registers a newly created project");
});
