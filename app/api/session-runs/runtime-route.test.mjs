import assert from "node:assert/strict";
import fs, { existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createJiti } from "jiti";

const home = await mkdtemp(join(tmpdir(), "pi-web-activity-route-"));
const agent = join(home, "agent");
const selectedProject = join(home, "selected-project");
const unrelatedProject = join(home, "unrelated-project");
const sessionsDir = join(agent, "sessions", "fixture");
const bin = join(home, "bin");
const gitCalls = join(home, "git-calls");
for (const directory of [selectedProject, unrelatedProject, sessionsDir, bin]) await mkdir(directory, { recursive: true });
for (const directory of [selectedProject, unrelatedProject]) await mkdir(join(directory, ".git"));
let fakeGit;
const previousNodeOptions = process.env.NODE_OPTIONS;
if (process.platform === "win32") {
  // Production resolves Git with execFile("git", ...), not a shell. A .cmd
  // shim is therefore not executable here; copy the real Node executable and
  // preload a fixture module so Windows exercises a genuine .exe path.
  const fakeGitScript = join(bin, "git-fixture.mjs");
  await writeFile(fakeGitScript, `import { appendFileSync, existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
const args = [...process.execArgv, ...process.argv.slice(1)];
const targetIndex = args.indexOf("-C");
const target = targetIndex >= 0 ? args[targetIndex + 1] ?? "" : "";
appendFileSync(process.env.PI_TEST_GIT_CALLS, String(target) + "\\n");
if (process.env.PI_TEST_GIT_GATE) {
  writeFileSync(process.env.PI_TEST_GIT_STARTED, "started\\n");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(process.env.PI_TEST_GIT_GATE)) Atomics.wait(wait, 0, 0, 50);
}
writeSync(1, [join(target, ".git"), join(target, ".git"), target, "main"].join("\\n") + "\\n");
process.exit(0);
`, "utf8");
  fakeGit = join(bin, "git.exe");
  await copyFile(process.execPath, fakeGit);
  process.env.NODE_OPTIONS = [previousNodeOptions, `--import=${pathToFileURL(fakeGitScript).href}`].filter(Boolean).join(" ");
} else {
  fakeGit = join(bin, "git");
  await writeFile(fakeGit, '#!/bin/sh\nprintf "%s\\n" "$2" >> "$PI_TEST_GIT_CALLS"\nif [ -n "$PI_TEST_GIT_GATE" ]; then printf "started\\n" > "$PI_TEST_GIT_STARTED"; while [ ! -f "$PI_TEST_GIT_GATE" ]; do /bin/sleep 0.05; done; fi\nprintf "%s\\n" "$2/.git" "$2/.git" "$2" main\n', "utf8");
}
await chmod(fakeGit, 0o755);
process.env.HOME = home;
process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
process.env.PI_TEST_GIT_CALLS = gitCalls;
process.env.PI_CODING_AGENT_DIR = agent;
process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "fixture-local", name: "Fixture Local" }, peers: [] });
process.env.PI_WEB_SUBPROJECTS_FILE = join(home, "subprojects.json");
process.env.PI_WEB_HIDDEN_FILE = join(home, "hidden.json");
process.env.PI_WEB_FAVORITES_FILE = join(home, "favorites.json");
process.env.PI_WEB_SESSION_CATEGORIES_FILE = join(home, "categories.json");
process.env.PI_WEB_VIEWED_FILE = join(home, "viewed.json");
process.env.PI_WEB_PROJECTS_FILE = join(home, "projects.json");
delete process.env.PI_WEB_BOUND_PORT;
await writeFile(process.env.PI_WEB_FAVORITES_FILE, JSON.stringify({ sessions: ["selected"] }));
await writeFile(process.env.PI_WEB_PROJECTS_FILE, JSON.stringify({ projects: [selectedProject, unrelatedProject].map((path) => ({ path, addedAt: "2026-01-01T00:00:00Z" })) }));

const parentPath = join(sessionsDir, "2026-01-01_parent.jsonl");
const selectedPath = join(sessionsDir, "2026-01-02_selected.jsonl");
const header = (id, cwd, parentSession) => ({ type: "session", version: 3, id, cwd, parentSession, timestamp: "2026-01-01T00:00:00.000Z" });
const message = (id) => ({ type: "message", id: `${id}-message`, parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "fixture" } });
await writeFile(parentPath, `${JSON.stringify(header("parent", unrelatedProject))}\n${JSON.stringify(message("parent"))}\n`);
await writeFile(selectedPath, `${JSON.stringify(header("selected", selectedProject, parentPath))}\n${JSON.stringify(message("selected"))}\n`);

const jiti = createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const { GET } = await jiti.import("./route.ts");
const { invalidateSessionListCache, updateSessionListCachesForMove } = await jiti.import("../../../lib/session-reader.ts");
const { resetSessionScanIndexForTests } = await jiti.import("../../../lib/session-list-scanner.ts");
const { clearSessionCaches } = await jiti.import("../../../lib/session-caches.ts");
const { invalidateProjectCache } = await jiti.import("../../../lib/worktree.ts");

test("favorites GET preserves lineage without resolving unrelated session or known-project Git", async () => {
  invalidateSessionListCache();
  const response = await GET(new Request("http://localhost/api/session-runs?scope=favorites&local=1"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.sessions.map((item) => item.session.id), ["selected"]);
  assert.equal(body.sessions[0].session.parentSessionId, "parent");
  assert.deepEqual(body.knownProjects.map((item) => item.path), [selectedProject]);
  const calls = (await readFile(gitCalls, "utf8")).trim().split("\n");
  assert.ok(calls.includes(selectedProject));
  assert.equal(calls.includes(unrelatedProject), false);
});

test("archived favorites use the same bounded project resolution", async () => {
  const archivedDir = join(agent, "archived_sessions", "fixture");
  await mkdir(archivedDir, { recursive: true });
  const parent = join(archivedDir, "2026-01-01_archived-parent.jsonl");
  const selected = join(archivedDir, "2026-01-02_archived-selected.jsonl");
  await writeFile(parent, `${JSON.stringify(header("archived-parent", unrelatedProject))}\n${JSON.stringify(message("archived-parent"))}\n`);
  await writeFile(selected, `${JSON.stringify(header("archived-selected", selectedProject, parent))}\n${JSON.stringify(message("archived-selected"))}\n`);
  await writeFile(process.env.PI_WEB_FAVORITES_FILE, JSON.stringify({ sessions: ["selected", "archived-selected"] }));
  invalidateSessionListCache();
  const response = await GET(new Request("http://localhost/api/session-runs?scope=favorites&local=1&archived=1"));
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.sessions.map((item) => item.session.id), ["archived-selected"]);
  assert.equal(body.sessions[0].session.parentSessionId, "archived-parent");
  assert.equal((await readFile(gitCalls, "utf8")).trim().split("\n").includes(unrelatedProject), false);
});

test("active local activity GET does not fail before runtime observation", async () => {
  invalidateSessionListCache();
  const response = await GET(new Request("http://localhost/api/session-runs?scope=local&local=1"));
  assert.equal(response.status, 200, await response.clone().text());
});

test("cold archived activity GET serves persisted scanner metadata without tail-reading JSONL files", async (t) => {
  const archivedDir = join(agent, "archived_sessions", "cold-meta");
  await mkdir(archivedDir, { recursive: true });
  const archivedId = "archived-cold-meta";
  const archivedPath = join(archivedDir, `2026-01-05_${archivedId}.jsonl`);
  await writeFile(archivedPath, [
    header(archivedId, selectedProject),
    { type: "message", id: "u1", parentId: null, timestamp: "2026-01-05T00:00:01.000Z", message: { role: "user", content: "Cold archived question" } },
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-05T00:00:02.000Z", message: { role: "assistant", provider: "openai", model: "gpt-5", stopReason: "stop", content: [{ type: "text", text: "done" }] } },
    { type: "custom", id: "r1", timestamp: "2026-01-05T00:00:03.000Z", customType: "session-recap-title:result", data: { recap: "Archived recap summary" } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");

  // Warm scan writes v2 scanner index and activity sidecar to disk; simulate a
  // sibling v2 channel deleting the sidecar first to also verify on-demand backfill.
  invalidateSessionListCache();
  const warmRes = await GET(new Request("http://localhost/api/session-runs?scope=local&local=1&archived=1"));
  assert.equal(warmRes.status, 200);
  const sidecarPath = join(agent, "pi-web-session-activity-index.json");
  await rm(sidecarPath, { force: true });
  invalidateSessionListCache();
  resetSessionScanIndexForTests();
  clearSessionCaches(archivedId);
  const backfillRes = await GET(new Request("http://localhost/api/session-runs?scope=local&local=1&archived=1"));
  assert.equal(backfillRes.status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(existsSync(sidecarPath), true, "tail-read miss must backfill the persisted activity sidecar");

  // Simulate process restart: drop in-memory list, scanner, and session metadata caches.
  invalidateSessionListCache();
  resetSessionScanIndexForTests();
  clearSessionCaches(archivedId);

  const openedTailFiles = [];
  const originalOpenSync = fs.openSync;
  t.mock.method(fs, "openSync", (filePath, ...rest) => {
    if (String(filePath) === archivedPath) openedTailFiles.push(String(filePath));
    return originalOpenSync(filePath, ...rest);
  });
  const openedScanStreams = [];
  const originalCreateReadStream = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (filePath, ...rest) => {
    if (String(filePath) === archivedPath) openedScanStreams.push(String(filePath));
    return originalCreateReadStream(filePath, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const coldRes = await GET(new Request("http://localhost/api/session-runs?scope=local&local=1&archived=1"));
  assert.equal(coldRes.status, 200);
  const coldBody = await coldRes.json();
  const item = coldBody.sessions.find((entry) => entry.session.id === archivedId);
  assert.ok(item, "cold archived session must be present");
  assert.equal(item.modelName, "openai/gpt-5");
  assert.equal(item.lastUserMessage, "Cold archived question");
  assert.equal(item.lastAskedAt, "2026-01-05T00:00:01.000Z");
  assert.equal(item.lastRecap?.recap, "Archived recap summary");
  assert.deepEqual(openedTailFiles, [], "cold archived metadata must hit persisted activity sidecar without tail reads");
  assert.deepEqual(openedScanStreams, [], "cold archived listing must hit persisted v2 scanner index without rescanning");
});

async function within(promise, message, timeoutMs = 15_000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function waitForSibling(siblingReached, request, timeoutMs) {
  return within(Promise.race([
    siblingReached,
    request.then((response) => { throw new Error(`request returned HTTP ${response.status} before sibling observation`); }),
  ]), "timed out waiting for sibling observation", timeoutMs);
}

test("the race fixture fails promptly if the request finishes or never reaches sibling observation", async () => {
  const never = new Promise(() => {});
  await assert.rejects(waitForSibling(never, Promise.resolve(new Response(null, { status: 500 }))), /HTTP 500 before sibling observation/);
  await assert.rejects(waitForSibling(never, never, 25), /timed out waiting for sibling observation/);
});

async function checkMoveDuringFavoriteEnrichment(t, archivedBefore) {
  const id = archivedBefore ? "race-restore" : "race-archive";
  const archivedDir = join(agent, "archived_sessions", "fixture");
  await mkdir(archivedDir, { recursive: true });
  const active = join(sessionsDir, `2026-01-03_${id}.jsonl`);
  const archived = join(archivedDir, `2026-01-03_${id}.jsonl`);
  const source = archivedBefore ? archived : active;
  const destination = archivedBefore ? active : archived;
  await writeFile(source, `${JSON.stringify(header(id, selectedProject))}\n${JSON.stringify(message(id))}\n`);
  await writeFile(process.env.PI_WEB_FAVORITES_FILE, JSON.stringify({ sessions: [] }));
  invalidateSessionListCache();
  invalidateProjectCache();

  const previousFetch = globalThis.fetch;
  const previousPort = process.env.PI_WEB_BOUND_PORT;
  const gate = join(home, `${id}-git-release`);
  const started = join(home, `${id}-git-started`);
  process.env.PI_TEST_GIT_GATE = gate;
  process.env.PI_TEST_GIT_STARTED = started;
  process.env.PI_WEB_BOUND_PORT = "30142";
  let releaseSibling;
  let markSibling;
  let siblingCalls = 0;
  const siblingReached = new Promise((resolve) => { markSibling = resolve; });
  const siblingGate = new Promise((resolve) => { releaseSibling = resolve; });
  globalThis.fetch = async () => {
    siblingCalls += 1;
    if (siblingCalls === 1) { markSibling(); await siblingGate; }
    return new Response(JSON.stringify({ protocol: 1, execution: {}, runningSessionIds: [] }), { status: 200 });
  };
  let request;
  t.after(async () => {
    releaseSibling();
    await writeFile(gate, "release\n");
    try {
      if (request) await within(request.catch(() => {}), "request did not settle during fixture cleanup");
    } finally {
      globalThis.fetch = previousFetch;
      if (previousPort === undefined) delete process.env.PI_WEB_BOUND_PORT; else process.env.PI_WEB_BOUND_PORT = previousPort;
      delete process.env.PI_TEST_GIT_GATE;
      delete process.env.PI_TEST_GIT_STARTED;
    }
  });
  request = GET(new Request(`http://localhost/api/session-runs?scope=favorites&local=1${archivedBefore ? "&archived=1" : ""}`));
  await waitForSibling(siblingReached, request);
  await writeFile(process.env.PI_WEB_FAVORITES_FILE, JSON.stringify({ sessions: [id] }));
  releaseSibling();
  for (let attempt = 0; attempt < 100 && !existsSync(started); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(existsSync(started), true, "new favorite project lookup must be in flight");
  await rename(source, destination);
  updateSessionListCachesForMove(id, source, destination, !archivedBefore);
  await writeFile(gate, "release\n");
  const response = await request;
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.sessions.some((item) => item.session.id === id), false);
}

test("a session archived during new-favorite enrichment is not returned as active", async (t) => {
  await checkMoveDuringFavoriteEnrichment(t, false);
});

test("a session restored during new-favorite enrichment is not returned as archived", async (t) => {
  await checkMoveDuringFavoriteEnrichment(t, true);
});

test.after(async () => {
  if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previousNodeOptions;
  await rm(home, { recursive: true, force: true });
});
