import assert from "node:assert/strict";
import test from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);
const suiteRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-sessions-")));
process.env.HOME = suiteRoot;
process.env.PI_CODING_AGENT_DIR = path.join(suiteRoot, "agent");
process.env.PI_WEB_HIDDEN_FILE = path.join(suiteRoot, "hidden.json");
process.env.PI_WEB_FAVORITES_FILE = path.join(suiteRoot, "favorites.json");
process.env.PI_WEB_SESSION_CATEGORIES_FILE = path.join(suiteRoot, "categories.json");
process.env.PI_WEB_SUBPROJECTS_FILE = path.join(suiteRoot, "subprojects.json");
process.env.PI_WEB_SESSION_ACTIVITY_CONFIG = JSON.stringify({ device: { id: "worktree-fixture", name: "Fixture" }, peers: [] });
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { GET, POST, PATCH, DELETE } = await jiti.import("./route.ts");
const { POST: bindWorktree } = await jiti.import("./bind/route.ts");
const { WorktreeAssociationRegistry } = await jiti.import("@/lib/worktree-associations");
const { projectIdentityKey } = await jiti.import("@/lib/project-identity");
const { closeWorktreeAssociationRuntime } = await jiti.import("@/lib/worktree-association-runtime");
const { emitActivityEvent, subscribeActivityEvents } = await jiti.import("@/lib/activity-events");
test.after(async () => {
  await closeWorktreeAssociationRuntime();
  await rm(suiteRoot, { recursive: true, force: true });
});
const { getPiSessionRoots } = await jiti.import("@/lib/session-archive");
const { AgentSessionWrapper } = await jiti.import("@/lib/rpc-manager");
const { GET: getSessions } = await jiti.import("@/app/api/sessions/route");

async function git(cwd, args) {
  await execFileAsync("git", ["-C", cwd, ...args]);
}

test("GET /api/worktrees supports basic, graph, and inspect queries", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-wt-route-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const repo = path.join(tempRoot, "repo");
  const linked = path.join(tempRoot, "linked");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Route Test"]);
  await git(repo, ["config", "user.email", "route-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# main\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial commit on main"]);
  await git(repo, ["worktree", "add", "-b", "feature/branch", linked]);
  await writeFile(path.join(linked, "feature.txt"), "hello worktree\n");
  await git(linked, ["add", "feature.txt"]);
  await git(linked, ["commit", "-m", "feature commit 1"]);
  // Keep a tracked unstaged entry first in porcelain output. This guards the
  // leading-space status columns and the first-character path redaction bug.
  await writeFile(path.join(linked, "feature.txt"), "changed after commit\n");

  // Keep several representative sensitive filenames in the synthetic fixture;
  // the inspect API must redact them without hiding an ordinary note.
  for (const file of [".env", "credentials.json", "id_rsa", "authorized_keys", "server.pem", ".npmrc", "config.env", "credentials-prod.json", "notes.txt"]) {
    await writeFile(path.join(linked, file), "synthetic fixture only\n");
  }
  await mkdir(path.join(linked, "secrets"));
  await writeFile(path.join(linked, "secrets", "secret.txt"), "synthetic fixture only\n");


  // 1. Basic query without graph=1
  const req1 = new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}`);
  const res1 = await GET(req1);
  assert.equal(res1.status, 200);
  const data1 = await res1.json();
  assert.equal(data1.isGit, true);
  assert.equal(data1.isTopLevel, true);
  assert.equal(data1.worktrees.length, 2);
  assert.equal(data1.graph, undefined);
  assert.equal(data1.associatedSessions, undefined);
  assert.ok(data1.worktrees.every((worktree) => worktree.associatedSessions === undefined));

  const nested = path.join(linked, "nested");
  await mkdir(nested);
  const nestedData = await (await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(nested)}`))).json();
  assert.equal(nestedData.currentWorktreePath, linked, "a subdirectory resolves to its registered worktree");

  // 2. Query with graph=1
  const req2 = new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1&refresh=1&sessionCwd=${encodeURIComponent(nested)}`);
  const traceFile = path.join(tempRoot, "git-trace.jsonl");
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = traceFile;
  let res2;
  try { res2 = await GET(req2); } finally {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  }
  const gitStarts = (await readFile(traceFile, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.event === "start" && entry.argv?.includes("worktree") && entry.argv?.includes("list"));
  assert.equal(gitStarts.length, 1, "one graph request reads the worktree inventory once");
  assert.equal(res2.status, 200);
  const data2 = await res2.json();
  assert.ok(data2.graph);
  assert.equal(data2.associatedSessions, undefined);
  assert.ok(data2.worktrees.every((worktree) => worktree.associatedSessions === undefined));
  assert.ok(data2.graph.worktrees.every((worktree) => Array.isArray(worktree.associatedSessions)));
  assert.equal(data2.sessionWorktreePath, linked);
  assert.equal(data2.graph.totalWorktrees, 2);
  assert.equal(data2.graph.targetBranch, "main");
  assert.equal(data2.graph.counts.main, 1);
  assert.equal(data2.graph.counts.active, 1);
  assert.equal(data2.graph.counts.wip, 1);
  assert.equal(data2.graph.deltaBasis, "topology-fork-base-first-parent");
  assert.ok(data2.graph.nodes.length >= 1);

  const activeWt = data2.graph.worktrees.find((w) => w.path === linked);
  assert.ok(activeWt);
  assert.equal(activeWt.status, "active");
  assert.equal(activeWt.ahead, 1);
  assert.equal(activeWt.branch, "feature/branch");
  assert.equal(activeWt.dirtySummary?.dirtyCount, 11);
  assert.equal(activeWt.dirtySummary?.unstagedCount, 1);
  assert.equal(activeWt.dirtySummary?.untrackedCount, 10);

  // Keep inspection read-only and do not surface sensitive-looking filenames.

  // 3. Inspect query for linked worktree
  const req3 = new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&inspect=${encodeURIComponent(linked)}`);
  const res3 = await GET(req3);
  assert.equal(res3.status, 200);
  const data3 = await res3.json();
  assert.ok(data3.inspection);
  assert.equal(data3.inspection.path, linked);
  assert.equal(data3.inspection.dirtyCount, 11);
  assert.equal(data3.inspection.commitMode, "since-base");
  assert.deepEqual(data3.inspection.commits.map((commit) => commit.subject), ["feature commit 1"]);
  const dirtyPaths = data3.inspection.dirtyFiles.map((file) => file.path);
  assert.equal(dirtyPaths.filter((file) => file === "[sensitive path omitted]").length, 9);
  assert.ok(dirtyPaths.includes("notes.txt"));
  assert.ok(dirtyPaths.includes("feature.txt"));
  assert.equal(dirtyPaths.some((file) => /\.env|credentials(?:-prod)?\.json|id_rsa|authorized_keys|server\.pem|\.npmrc|secrets\//.test(file)), false);

  const reqMain = new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&inspect=${encodeURIComponent(repo)}`);
  const resMain = await GET(reqMain);
  assert.equal(resMain.status, 200);
  const dataMain = await resMain.json();
  assert.equal(dataMain.inspection.commitMode, "head-history");
  assert.deepEqual(dataMain.inspection.commits.map((commit) => commit.subject), ["initial commit on main"]);

  // A path outside the registered worktree set must never be passed to git.
  const outside = path.join(tempRoot, "outside");
  const req4 = new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&inspect=${encodeURIComponent(outside)}`);
  const res4 = await GET(req4);
  assert.equal(res4.status, 400);
});

function jsonRequest(method, body) {
  return new Request("http://localhost/api/worktrees", { method, headers: { Host: "localhost", "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

test("POST, PATCH and DELETE /api/worktrees manage plain Git worktrees and keep their branches", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-wt-mutate-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "repo");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Route Test"]);
  await git(repo, ["config", "user.email", "route-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# main\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial commit on main"]);

  const unconfigured = await POST(jsonRequest("POST", { cwd: repo, branch: "not-created" }));
  assert.equal(unconfigured.status, 400);
  assert.match((await unconfigured.json()).error, /Add \/.worktrees\/ to the project root .gitignore/);
  await writeFile(path.join(repo, ".gitignore"), "/.worktrees/\nfixture-cache/\n");
  await git(repo, ["add", ".gitignore"]);
  await git(repo, ["commit", "-m", "ignore task checkouts"]);

  const created = await POST(jsonRequest("POST", { cwd: repo, branch: "侧边提问" }));
  assert.equal(created.status, 200);
  const worktree = await created.json();
  assert.equal(worktree.branch, "侧边提问");
  assert.equal(worktree.path, path.join(repo, ".worktrees", "侧边提问"));

  const renamed = await PATCH(jsonRequest("PATCH", { cwd: repo, path: worktree.path, branch: "side-ask" }));
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { path: worktree.path, branch: "side-ask" });
  const listed = await (await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}`))).json();
  const listedWorktree = listed.worktrees.find((row) => row.path === worktree.path);
  assert.deepEqual(listedWorktree, { path: worktree.path, branch: "side-ask", isMain: false });

  const mainRename = await PATCH(jsonRequest("PATCH", { cwd: repo, path: repo, branch: "trunk" }));
  assert.equal(mainRename.status, 400);

  await writeFile(path.join(worktree.path, "draft.txt"), "uncommitted\n");
  const refused = await DELETE(jsonRequest("DELETE", { cwd: repo, path: worktree.path }));
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).dirty, true);
  const forced = await DELETE(jsonRequest("DELETE", { cwd: repo, path: worktree.path, force: true }));
  assert.equal(forced.status, 409, "the API must not discard uncommitted data even when force is requested");
  assert.equal(await readFile(path.join(worktree.path, "draft.txt"), "utf8"), "uncommitted\n");
  await rm(path.join(worktree.path, "draft.txt"));

  const ignored = path.join(worktree.path, "fixture-cache");
  await mkdir(ignored);
  await writeFile(path.join(ignored, "keep.txt"), "ignored data\n");
  const ignoredResponse = await DELETE(jsonRequest("DELETE", { cwd: repo, path: worktree.path, force: true }));
  assert.equal(ignoredResponse.status, 409, "ignored files must not be silently discarded");
  const ignoredPayload = await ignoredResponse.json();
  assert.equal(ignoredPayload.ignored, true);
  assert.equal(await readFile(path.join(ignored, "keep.txt"), "utf8"), "ignored data\n");

  await writeFile(path.join(worktree.path, "uncommitted.txt"), "keep uncommitted\n");
  const dirtyWithAllowIgnored = await DELETE(jsonRequest("DELETE", { cwd: repo, path: worktree.path, force: true, allowIgnored: true }));
  assert.equal(dirtyWithAllowIgnored.status, 409, "uncommitted files must stay protected even when allowIgnored is set");
  assert.equal((await dirtyWithAllowIgnored.json()).dirty, true);
  await rm(path.join(worktree.path, "uncommitted.txt"));

  const unmerged = await POST(jsonRequest("POST", { cwd: repo, branch: "unmerged-topic" }));
  assert.equal(unmerged.status, 200);
  const unmergedWorktree = await unmerged.json();
  await writeFile(path.join(unmergedWorktree.path, "topic.txt"), "commit me\n");
  await git(unmergedWorktree.path, ["add", "topic.txt"]);
  await git(unmergedWorktree.path, ["commit", "-m", "unmerged work"]);
  const unmergedDelete = await DELETE(jsonRequest("DELETE", { cwd: repo, path: unmergedWorktree.path, allowIgnored: true }));
  assert.equal(unmergedDelete.status, 409, "unmerged commits must stay protected");
  assert.equal((await unmergedDelete.json()).unmerged, true);
  await git(repo, ["merge", "--ff-only", "unmerged-topic"]);
  const graphAfterFf = await (await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1&refresh=1`))).json();
  const ffRow = graphAfterFf.graph.worktrees.find((row) => row.path === unmergedWorktree.path);
  assert.equal(ffRow?.status, "merged");

  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setInterval(() => {}, 1000)"], { cwd: worktree.path, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child.stdout, "data");
  const busy = await DELETE(jsonRequest("DELETE", { cwd: repo, path: worktree.path, allowIgnored: true }));
  assert.equal(busy.status, 409, "a process using the worktree prevents removal");
  child.kill();
  await once(child, "exit");
  const removed = await DELETE(jsonRequest("DELETE", { cwd: repo, path: worktree.path, allowIgnored: true }));
  if (process.platform === "win32") {
    assert.equal(removed.status, 409, "unsupported process inspection must fail closed");
    assert.match((await removed.json()).error, /process inspection is unavailable/);
    return;
  }
  assert.equal(removed.status, 200);
  const removedMerged = await DELETE(jsonRequest("DELETE", { cwd: repo, path: unmergedWorktree.path }));
  assert.equal(removedMerged.status, 200);
  const after = await (await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}`))).json();
  assert.equal(after.worktrees.length, 1);
  const { stdout } = await execFileAsync("git", ["-C", repo, "branch", "--list", "side-ask"]);
  assert.match(stdout, /side-ask/);
});

test("GET falls back to the project root for a removed linked worktree", async (t) => {
  const tempRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), "pi-web-wt-removed-")));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "repo");
  const removed = path.join(repo, ".worktrees", "feature");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Route Test"]);
  await git(repo, ["config", "user.email", "route-test@example.invalid"]);
  await writeFile(path.join(repo, "README.md"), "# main\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await mkdir(path.dirname(removed), { recursive: true });
  await git(repo, ["worktree", "add", "-b", "feature", removed]);
  await git(repo, ["worktree", "remove", "--force", removed]);
  const response = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(removed)}`));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.projectRoot, repo);
  assert.equal(data.worktrees.length, 1);
  assert.equal(data.currentWorktreePath, null);
});

test("worktree mutations require JSON and an existing directory", async () => {
  const plain = new Request("http://localhost/api/worktrees", { method: "POST", headers: { Host: "localhost" }, body: "{}" });
  assert.equal((await POST(plain)).status, 415);
  assert.equal((await DELETE(jsonRequest("DELETE", { path: "/tmp/x" }))).status, 400);
  assert.equal((await PATCH(jsonRequest("PATCH", { cwd: "/definitely/not/allowed", path: "/x", branch: "y" }))).status, 400);
});

test("GET associates hidden, categorized and archived sessions until their files are removed", async (t) => {
  const repo = path.join(suiteRoot, "visibility-repo");
  const linked = path.join(repo, ".worktrees", "task");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Route Test"]);
  await git(repo, ["config", "user.email", "route-test@example.invalid"]);
  await writeFile(path.join(repo, "README.md"), "# fixture\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  await mkdir(path.dirname(linked), { recursive: true });
  await git(repo, ["worktree", "add", "-b", "task", linked]);

  const identity = await stat(linked, { bigint: true });
  const roots = getPiSessionRoots();
  const makeSession = async (id, root, cwd = linked, bind = false) => {
    const directory = path.join(root, "project");
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `${id}.jsonl`);
    const entries = [
      { type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd },
      { type: "message", id: `${id}-user`, parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: id } },
      ...(bind ? [{ type: "custom", id: `${id}-binding`, parentId: `${id}-user`, timestamp: "2026-01-01T00:00:02.000Z", customType: "pi-web:worktree-binding", data: {
        version: 1, action: "bind", relation: "creator", projectRoot: repo, worktreePath: bind === "legacy-main" ? repo : linked,
        worktreeIdentity: bind === "legacy" || bind === "legacy-main"
          ? { dev: String(identity.dev), ino: 0, birthtimeMs: 123 }
          : { dev: String(identity.dev), ino: String(identity.ino) },
      } }] : []),
    ];
    await writeFile(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    return file;
  };
  const projectHiddenFile = await makeSession("project-hidden", roots.sessionsDir, repo, true);
  await makeSession("legacy-binding", roots.sessionsDir, repo, "legacy");
  await makeSession("legacy-main", roots.sessionsDir, repo, "legacy-main");
  await makeSession("session-hidden", roots.sessionsDir, repo, true);
  await makeSession("favorite", roots.sessionsDir);
  await makeSession("completed", roots.sessionsDir);
  await makeSession("archived-hidden", roots.archivedSessionsDir, repo, true);
  const moved = await makeSession("moved", roots.sessionsDir);
  const vanished = await makeSession("vanished", roots.sessionsDir);
  const liveMoved = await makeSession("live-moved", roots.sessionsDir);
  const liveVanished = await makeSession("live-vanished", roots.sessionsDir);
  const liveNew = path.join(roots.sessionsDir, "project", "live-new.jsonl");
  await makeSession("deleted", roots.deletedSessionsDir);

  const runtime = (id, filePath) => {
    const timestamp = "2026-01-01T00:00:00.000Z";
    const manager = {
      getHeader: () => ({ type: "session", id, cwd: linked, timestamp }),
      getEntries: () => [{ type: "message", id: `${id}-user`, parentId: null, timestamp, message: { role: "user", content: id } }],
      getSessionFile: () => filePath,
      getSessionId: () => id,
      getSessionName: () => undefined,
      getCwd: () => linked,
    };
    const wrapper = new AgentSessionWrapper({ sessionId: id, sessionFile: filePath, sessionManager: manager, agent: {}, dispose() {} });
    wrapper.isRunning = () => false;
    wrapper.hasPendingUserInteraction = () => false;
    wrapper.getExecutionState = () => ({ active: false });
    return wrapper;
  };
  const previousSessions = globalThis.__piSessions;
  const wrappers = [runtime("live-moved", liveMoved), runtime("live-vanished", liveVanished), runtime("live-new", liveNew)];
  globalThis.__piSessions = new Map(wrappers.map((wrapper) => [wrapper.sessionId, wrapper]));
  for (const wrapper of wrappers) emitActivityEvent({ kind: "session", sessionId: wrapper.sessionId });
  t.after(async () => {
    globalThis.__piSessions = previousSessions;
    for (const wrapper of wrappers) wrapper.destroy();
    await Promise.all(wrappers.map((wrapper) => wrapper.waitUntilDisposed()));
  });

  await writeFile(process.env.PI_WEB_HIDDEN_FILE, JSON.stringify({ sessions: ["session-hidden"], projects: [repo], devices: [], visibleSessions: [] }));
  await writeFile(process.env.PI_WEB_FAVORITES_FILE, JSON.stringify({ sessions: ["favorite"] }));
  await writeFile(process.env.PI_WEB_SESSION_CATEGORIES_FILE, JSON.stringify({ to_discuss: [], to_revise: [], completed: ["completed"] }));

  const readRows = async () => {
    const response = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1`));
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    const rows = data.graph.worktrees.find((worktree) => worktree.path === linked).associatedSessions;
    return new Map(rows.map((row) => [row.id, row]));
  };
  const waitForRows = async (matches) => {
    let rows, lastError;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        rows = await readRows();
        if (matches(rows)) return rows;
      } catch (error) {
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (lastError) throw lastError;
    return rows;
  };
  const expectedIds = ["project-hidden", "session-hidden", "favorite", "completed", "archived-hidden", "moved", "vanished", "live-moved", "live-vanished", "live-new"].sort();
  const before = await waitForRows((rows) => JSON.stringify([...rows.keys()].sort()) === JSON.stringify(expectedIds));
  assert.deepEqual([...before.keys()].sort(), expectedIds);
  assert.ok(before.get("project-hidden").relations.includes("creator"));
  assert.equal(before.get("project-hidden").hidden, true);
  assert.equal(before.get("favorite").favorite, true);
  assert.equal(before.get("completed").category, "completed");
  assert.equal(before.get("archived-hidden").archived, true);
  assert.equal(before.get("archived-hidden").hidden, undefined);
  assert.equal(before.has("deleted"), false);
  const legacyGraphResponse = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1`));
  assert.equal(legacyGraphResponse.status, 200);
  const legacyGraph = await legacyGraphResponse.json();
  const mainLegacyRows = legacyGraph.graph.worktrees.find((worktree) => worktree.path === repo).associatedSessions;
  assert.ok(mainLegacyRows.some((row) => row.id === "legacy-binding"));
  assert.deepEqual(mainLegacyRows.find((row) => row.id === "legacy-main").relations, ["cwd"]);
  assert.equal(legacyGraph.graph.worktrees.find((worktree) => worktree.path === linked).associatedSessions.some((row) => row.id === "legacy-binding"), false);
  const expectedWarnings = [
    { worktreePath: linked, sessionId: "legacy-binding", relation: "creator", reason: "identity_unavailable" },
    { worktreePath: repo, sessionId: "legacy-main", relation: "creator", reason: "identity_unavailable" },
  ].sort((left, right) => left.sessionId.localeCompare(right.sessionId));
  assert.deepEqual(legacyGraph.unverifiedWorktreeBindings.sort((left, right) => left.sessionId.localeCompare(right.sessionId)), expectedWarnings);

  const compactResponse = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&associations=1`));
  assert.equal(compactResponse.status, 200);
  const compact = await compactResponse.json();
  assert.equal(compact.graph, undefined);
  assert.equal(compact.associationsAvailable, true);
  assert.deepEqual(compact.unverifiedWorktreeBindings.sort((left, right) => left.sessionId.localeCompare(right.sessionId)), expectedWarnings);
  assert.equal(compact.worktreeAssociations[repo], undefined, "the list needs only linked worktree memberships");
  const memberships = compact.worktreeAssociations[linked];
  assert.deepEqual(memberships.map((row) => row.id).sort(), expectedIds);
  assert.deepEqual(memberships.find((row) => row.id === "project-hidden").relations, ["creator"]);
  assert.ok(memberships.every((row) => Object.keys(row).sort().join(",") === "id,relations"));

  const focusedResponse = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1&mainSessionId=project-hidden`));
  const focused = await focusedResponse.json();
  assert.equal(focusedResponse.status, 200);
  assert.deepEqual(focused.graph.worktrees.find((worktree) => worktree.path === repo).associatedSessions.map((row) => row.id), ["project-hidden"]);
  assert.deepEqual(focused.graph.worktrees.find((worktree) => worktree.path === linked).associatedSessions.map((row) => row.id).sort(), expectedIds);
  const noMain = await (await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1&mainSessionId=`))).json();
  assert.deepEqual(noMain.graph.worktrees.find((worktree) => worktree.path === repo).associatedSessions, []);

  const foreign = path.join(suiteRoot, "foreign-binding-repo");
  await execFileAsync("git", ["init", "-b", "main", foreign]);
  await git(foreign, ["config", "user.name", "Route Test"]);
  await git(foreign, ["config", "user.email", "route-test@example.invalid"]);
  await git(foreign, ["commit", "--allow-empty", "-m", "initial"]);
  const denied = await bindWorktree(jsonRequest("POST", { cwd: foreign, worktreePath: foreign, sessionId: "legacy-binding", relation: "creator" }));
  assert.equal(denied.status, 409, "a session cannot be rebound across projects");
  const rebindingEvents = [];
  const stopRebindingEvents = subscribeActivityEvents((event) => rebindingEvents.push(event));
  try {
    const rebound = await bindWorktree(jsonRequest("POST", { cwd: repo, worktreePath: linked, sessionId: "legacy-binding", relation: "creator" }));
    assert.equal(rebound.status, 200, await rebound.clone().text());
    assert.equal((await rebound.json()).appended, true);
    const recovered = await waitForRows((rows) => rows.get("legacy-binding")?.relations.includes("creator"));
    assert.ok(recovered.get("legacy-binding")?.relations.includes("creator"));
    assert.ok(rebindingEvents.some((event) => event.sessionId === "legacy-binding" && event.worktreeAssociationChanged === true
      && event.worktreeProjectKey === projectIdentityKey(repo)), "rebind broadcasts the changed project association");
    const partial = await (await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1`))).json();
    assert.deepEqual(partial.unverifiedWorktreeBindings, expectedWarnings.filter((warning) => warning.sessionId === "legacy-main"));
    const reboundMain = await bindWorktree(jsonRequest("POST", { cwd: repo, worktreePath: repo, sessionId: "legacy-main", relation: "creator" }));
    assert.equal(reboundMain.status, 200, await reboundMain.clone().text());
    let recoveredMain;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const response = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&graph=1`));
      assert.equal(response.status, 200);
      recoveredMain = await response.json();
      if (!recoveredMain.unverifiedWorktreeBindings) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(recoveredMain?.unverifiedWorktreeBindings, undefined, "a verified rebind clears the main worktree warning");
    assert.ok(recoveredMain.graph.worktrees.find((worktree) => worktree.path === repo).associatedSessions
      .find((row) => row.id === "legacy-main").relations.includes("creator"));
    assert.ok(rebindingEvents.some((event) => event.sessionId === "legacy-main" && event.worktreeAssociationChanged === true
      && event.worktreeProjectKey === projectIdentityKey(repo)), "main rebind broadcasts the changed project association");
  } finally { stopRebindingEvents(); }

  const archivedMoved = path.join(roots.archivedSessionsDir, "project", "moved.jsonl");
  await rename(moved, archivedMoved);
  assert.equal((await waitForRows((rows) => rows.get("moved")?.archived === true)).get("moved")?.archived, true);
  await rename(archivedMoved, moved);
  assert.equal((await waitForRows((rows) => rows.get("moved")?.archived === false)).get("moved")?.archived, false);

  await rename(moved, path.join(roots.deletedSessionsDir, "project", "moved.jsonl"));
  await rm(vanished);
  await rename(liveMoved, path.join(roots.deletedSessionsDir, "project", "live-moved.jsonl"));
  await rm(liveVanished);
  const after = await readRows();
  for (const id of ["moved", "vanished", "live-moved", "live-vanished"]) assert.equal(after.has(id), false);
  assert.equal(after.has("live-new"), true, "a runtime that has not created its first file is not deleted");
  assert.equal(after.has("project-hidden"), true);
  assert.equal(after.has("archived-hidden"), true);

  const events = [];
  const unsubscribe = subscribeActivityEvents((event) => events.push(event));
  try {
    await appendFile(projectHiddenFile, `${JSON.stringify({ type: "custom", id: "release", timestamp: "2026-01-01T00:00:03.000Z", customType: "pi-web:worktree-binding", data: { version: 1, action: "release", relation: "creator", projectRoot: repo, worktreePath: linked } })}\n`);
    const released = await waitForRows((rows) => !rows.has("project-hidden"));
    assert.equal(released.has("project-hidden"), false);
    assert.ok(events.some((event) => event.sessionId === "project-hidden" && event.worktreeAssociationChanged === true && event.worktreeProjectKey === projectIdentityKey(repo)));
  } finally { unsubscribe(); }

  const lookup = async (id, includeHidden = true) => (await (await getSessions(new Request(
    `http://localhost/api/sessions?sessionId=${id}${includeHidden ? "&includeHidden=1" : ""}`,
  ))).json()).sessions;
  assert.equal((await lookup("live-new"))[0]?.id, "live-new");
  assert.deepEqual(await lookup("live-new", false), []);
  assert.deepEqual(await lookup("live-moved"), []);
  assert.deepEqual(await lookup("live-vanished"), []);
});

test("compact associations report an unverified main binding without linked worktrees", async (t) => {
  const repo = path.join(suiteRoot, "legacy-main-only-repo");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Route Test"]);
  await git(repo, ["config", "user.email", "route-test@example.invalid"]);
  await git(repo, ["commit", "--allow-empty", "-m", "initial"]);
  const identity = await stat(repo, { bigint: true });
  const directory = path.join(getPiSessionRoots().sessionsDir, "legacy-main-only");
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, "main-only.jsonl");
  t.after(() => rm(file, { force: true }));
  await writeFile(file, [
    { type: "session", version: 3, id: "main-only", timestamp: "2026-01-01T00:00:00.000Z", cwd: repo },
    { type: "custom", id: "binding", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", customType: "pi-web:worktree-binding", data: {
      version: 1, action: "bind", relation: "creator", projectRoot: repo, worktreePath: repo,
      worktreeIdentity: { dev: String(identity.dev), ino: 0, birthtimeMs: 123 },
    } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const read = async (query) => {
    const response = await GET(new Request(`http://localhost/api/worktrees?cwd=${encodeURIComponent(repo)}&${query}=1`));
    const data = await response.json();
    assert.equal(response.status, 200, JSON.stringify(data));
    return data;
  };
  const waitForWarning = async (query) => {
    let lastError;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        const data = await read(query);
        if (data.unverifiedWorktreeBindings?.length) {
          if (lastError) t.diagnostic(`registration recovered: ${lastError.message}`);
          return data;
        }
      } catch (error) { lastError = error; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (lastError) throw lastError;
    assert.fail(`${query} did not report the legacy binding`);
  };
  const expected = [{ worktreePath: repo, sessionId: "main-only", relation: "creator", reason: "identity_unavailable" }];
  const compact = await waitForWarning("associations");
  assert.equal(compact.associationsAvailable, true);
  assert.deepEqual(compact.worktreeAssociations, {});
  assert.deepEqual(compact.unverifiedWorktreeBindings, expected);
  const graph = await waitForWarning("graph");
  assert.deepEqual(graph.unverifiedWorktreeBindings, expected);
  assert.deepEqual(graph.graph.worktrees[0].associatedSessions.find((row) => row.id === "main-only").relations, ["cwd"]);
});

test("association projection covers nested cwd, storage labels, archive, children and deleted-session exclusion", async () => {
  const project = path.join(suiteRoot, "projection-repo");
  const main = project;
  const task = path.join(project, ".worktrees", "task");
  await mkdir(task, { recursive: true });
  const { dev, ino } = await stat(task, { bigint: true });
  const session = (id, cwd, extra = {}) => ({
    id,
    path: `/sessions/${id}.jsonl`,
    cwd,
    projectRoot: project,
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:00.000Z",
    messageCount: 1,
    firstMessage: id,
    ...extra,
  });
  const owner = session("owner", main);
  const childRelation = (parentSessionId, kind = "subagent") => kind === "side"
    ? { kind, parentSessionId }
    : { kind, parentSessionId, profile: "worker", description: "child", status: "completed" };
  const child = session("child", `${task}/src`, { relation: childRelation("owner") });
  const side = session("side", `${task}/nested`, { relation: childRelation("owner", "side") });
  const archived = session("archived", task, { archived: true });
  const orphan = session("orphan", task, { relation: childRelation("missing") });
  const cycleA = session("cycle-a", task, { relation: childRelation("cycle-b") });
  const cycleB = session("cycle-b", task, { relation: childRelation("cycle-a") });
  const deleted = session("deleted", task, { path: `${getPiSessionRoots().deletedSessionsDir}/repo/deleted.jsonl` });
  const sessions = [
    owner,
    child,
    side,
    archived,
    orphan,
    cycleA,
    cycleB,
    deleted,
    session("ordinary", `${task}/src`),
    session("favorite", main),
    session("to-discuss", main),
    session("to-revise", main),
    session("completed", main),
  ];
  const state = {
    version: 1,
    bindings: [{
      data: { version: 1, action: "bind", relation: "creator", projectRoot: project, worktreePath: task, worktreeIdentity: { dev: String(dev), ino: String(ino) } },
      createdAt: "2026-01-01T00:00:00.000Z",
    }],
    creations: [],
    pendingCreations: [],
    uncertain: false,
  };
  const runtime = new Map([["owner", { status: "running", execution: { active: true } }], ["archived", { status: "running" }]]);
  const registry = new WorktreeAssociationRegistry();
  for (const row of sessions) registry.upsert(row, row.id === owner.id ? state : undefined);
  const associations = registry.lookup({
    projectRoot: project,
    worktrees: [{ path: main }, { path: task }],
    favoriteSessionIds: new Set(["favorite"]),
    categoryBySessionId: new Map([
      ["to-discuss", "to_discuss"],
      ["to-revise", "to_revise"],
      ["completed", "completed"],
    ]),
    runtime: (id) => runtime.get(id),
  });
  const mainRows = new Map(associations[main].map((row) => [row.id, row]));
  const taskRows = new Map(associations[task].map((row) => [row.id, row]));
  assert.deepEqual([...mainRows.keys()].sort(), ["completed", "favorite", "owner", "to-discuss", "to-revise"].sort());
  assert.deepEqual([...taskRows.keys()].sort(), ["archived", "ordinary", "owner"].sort());
  assert.equal(mainRows.get("favorite")?.favorite, true);
  assert.equal(mainRows.get("to-discuss")?.category, "to_discuss");
  assert.equal(mainRows.get("to-revise")?.category, "to_revise");
  assert.equal(mainRows.get("completed")?.category, "completed");
  assert.equal(taskRows.get("archived")?.status, "archived");
  assert.equal(taskRows.get("archived")?.archived, true);
  assert.equal(taskRows.get("owner")?.status, "running");
  assert.ok(taskRows.get("owner")?.relations.includes("creator"));
  assert.ok(taskRows.get("owner")?.relations.includes("child-cwd"));
  assert.equal(taskRows.has("deleted"), false);
  assert.equal(taskRows.has("orphan"), false);
  assert.equal(taskRows.has("cycle-a"), false);
  assert.equal(taskRows.has("cycle-b"), false);

  const remounted = new WorktreeAssociationRegistry();
  remounted.upsert(owner, { ...state, bindings: [{ ...state.bindings[0], data: { ...state.bindings[0].data, worktreeIdentity: { dev: String(dev + 1n), ino: String(ino) } } }] });
  const remountedAssociations = remounted.lookup({ projectRoot: project, worktrees: [{ path: main }, { path: task }] });
  assert.ok(remountedAssociations[task].some((row) => row.id === "owner"), "a remount may change st_dev without replacing the worktree");

  const replaced = new WorktreeAssociationRegistry();
  replaced.upsert(owner, { ...state, bindings: [{ ...state.bindings[0], data: { ...state.bindings[0].data, worktreeIdentity: { dev: String(dev), ino: String(ino + 1n) } } }] });
  const unverified = replaced.lookup({ projectRoot: project, worktrees: [{ path: main }, { path: task }] });
  assert.deepEqual(unverified[task], [], "a replacement directory cannot inherit an old binding");

  const legacy = new WorktreeAssociationRegistry();
  legacy.upsert(owner, { ...state, bindings: [{ ...state.bindings[0], data: { ...state.bindings[0].data,
    worktreeIdentity: { dev: String(dev), ino: 0, birthtimeMs: 123 } } }] });
  legacy.upsert(session("other", task));
  const warnings = [];
  const partial = legacy.lookup({ projectRoot: project, worktrees: [{ path: main }, { path: task }],
    onUnverifiedBinding: (warning) => warnings.push(warning) });
  assert.deepEqual(partial[main].map((row) => row.id), ["owner"], "the independent cwd association remains available");
  assert.deepEqual(partial[task].map((row) => row.id), ["other"], "the legacy binding does not hide verified associations");
  assert.deepEqual(warnings, [{ worktreePath: task, sessionId: "owner", relation: "creator", reason: "identity_unavailable" }]);

  const indexed = new WorktreeAssociationRegistry();
  const legacyState = (worktreePath) => ({ ...state, bindings: [{ ...state.bindings[0], data: { ...state.bindings[0].data,
    worktreePath, worktreeIdentity: { dev: String(dev), ino: 0, birthtimeMs: 123 } } }] });
  const secondOwner = session("second-owner", main);
  indexed.upsert(owner, legacyState(task));
  indexed.upsert(secondOwner, legacyState(task));
  assert.equal(indexed.unverifiedPaths.size, 1);
  assert.deepEqual([...indexed.unverifiedPaths.values()][0], new Set(["owner", "second-owner"]));
  indexed.upsert(owner, legacyState(main));
  assert.equal(indexed.unverifiedPaths.size, 2);
  assert.ok([...indexed.unverifiedPaths.values()].some((ids) => ids.size === 1 && ids.has("second-owner")));
  assert.ok([...indexed.unverifiedPaths.values()].some((ids) => ids.size === 1 && ids.has("owner")));
  indexed.remove(secondOwner.id);
  assert.equal(indexed.unverifiedPaths.size, 1, "removing the last old-path member clears its bucket");
  indexed.remove(owner.id);
  assert.equal(indexed.unverifiedPaths.size, 0, "removing the final member clears the index");
});
