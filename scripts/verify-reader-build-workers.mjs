import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export async function run(buildRoot = ".next") {
  const build = resolve(buildRoot, "server/app/api");
  const fixture = mkdtempSync(join(tmpdir(), "pi-web-build-workers-"));
  try {
    // Git can report the long spelling even when Windows supplies an 8.3 temp path.
    const home = realpathSync.native(fixture);
    console.log(JSON.stringify({ resource: home, purpose: "compiled worker fixture", cleanup: "finally" }));
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("PI_") || /(?:TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i.test(name)) delete process.env[name];
    }
    const agent = join(home, "agent");
    const ledger = join(home, "ledger");
    const project = join(home, "repo");
    const sessions = join(agent, "sessions", "repo");
    const id = "worker-fixture";
    const deviceId = "build-worker-fixture";
    const timestamp = "2026-01-01T00:00:00.000Z";
    Object.assign(process.env, {
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), PI_CODING_AGENT_DIR: agent,
      PI_WEB_LIVE_EVENT_STATE_ROOT: ledger, PI_WEB_SESSION_ACTIVITY_CONFIG: JSON.stringify({ device: { id: deviceId }, peers: [] }),
    });
    for (const path of [ledger, project, sessions]) mkdirSync(path, { recursive: true });
    const git = (...args) => execFileSync("git", ["-C", project, "-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
      "-c", "core.hooksPath=", "-c", "commit.gpgsign=false", ...args], { stdio: "ignore" });
    git("init", "-b", "main", "--template=");
    git("commit", "--allow-empty", "-m", "Fixture");
    const lines = entries => entries.map(entry => JSON.stringify(entry) + "\n").join("");
    const { dev, ino } = statSync(project, { bigint: true });
    writeFileSync(join(sessions, `${id}.jsonl`), lines([
      { type: "session", version: 3, id, timestamp, cwd: project },
      { type: "custom", id: "bind", timestamp, customType: "pi-web:worktree-binding",
        data: { version: 1, action: "bind", relation: "task-root", projectRoot: project, worktreePath: project, worktreeIdentity: { dev: String(dev), ino: String(ino) } } },
    ]));
    const key = createHash("sha256").update(`${deviceId}\0${id}`).digest("hex").slice(0, 32);
    writeFileSync(join(ledger, `${key}.jsonl`), lines([
      { schemaVersion: 1, sessionId: id, deviceId, bootId: "fixture-boot", cursor: 1, recordedAt: timestamp, event: { type: "agent_start" } },
    ]), { mode: 0o600 });

    const require = createRequire(import.meta.url);
    const threads = require("node:worker_threads");
    const NativeWorker = threads.Worker;
    const serverBuild = realpathSync(resolve(buildRoot, "server"));
    const loaded = [];
    threads.Worker = class VerifiedWorker extends NativeWorker {
      constructor(filename, options) {
        const path = filename instanceof URL ? fileURLToPath(filename) : resolve(filename);
        try {
          const child = relative(serverBuild, realpathSync(path));
          assert.ok(child && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child), "worker must come from the production artifact");
          loaded.push(child);
        } catch (error) {
          console.error("[compiled-worker] invalid entry path:", path);
          throw error;
        }
        super(filename, options);
        this.on("error", error => console.error("[compiled-worker] startup failed:", error));
      }
    };
    const get = async (route, path) => {
      const { routeModule } = require(join(build, route, "route.js"));
      await routeModule.ensureUserland();
      const response = await routeModule.userland.GET(new Request(`http://localhost${path}`, { headers: { host: "localhost" } }),
        { params: Promise.resolve({ id }) });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const live = await get("agent/[id]/live", `/api/agent/${id}/live`);
    assert.equal(live.outcome, "replayed");
    assert.equal(live.durableLedger.lastPersistedCursor, 1);
    assert.deepEqual(live.events.map(event => event.cursor), [1]);
    const worktreeGraph = await get("worktrees", `/api/worktrees?graph=1&cwd=${encodeURIComponent(project)}`);
    const worktree = worktreeGraph.graph.worktrees.find(row => relative(project, realpathSync.native(row.path)) === "");
    assert.ok(worktree, "compiled Git graph must list the physical fixture worktree");
    const associations = worktree.associatedSessions;
    assert.deepEqual(associations.map(session => session.id), [id]);
    assert.ok(associations[0].relations.includes("task-root"));
    assert.equal(new Set(loaded).size, 1);
    return { compiledReaderWorkers: "ledger-replay-and-git-association-passed", entries: loaded };
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await run(process.argv[2] || ".next")));
}
