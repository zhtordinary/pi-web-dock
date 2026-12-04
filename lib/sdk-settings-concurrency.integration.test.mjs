import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import test from "node:test";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

// Both processes use the locked SDK and an isolated, initially absent settings file.
async function runScenario(t, fixedFixture) {
  const root = await mkdtemp(join(tmpdir(), "reader-sdk-missing-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const settingsPath = join(agentDir, "settings.json");
  const resumePath = join(root, "resume");
  await mkdir(agentDir); await mkdir(cwd);
  // This fixture verifies the test harness, not the installed SDK implementation.
  const fixture = fixedFixture ? `
    storage.withLock = (scope, edit) => {
      const path = scope === "global" ? storage.globalSettingsPath : storage.projectSettingsPath;
      mkdirSync(dirname(path), { recursive: true });
      const release = storage.acquireLockSyncWithRetry(path);
      try {
        const current = existsSync(path) ? readFileSync(path, "utf8") : undefined;
        const next = edit(current);
        if (next !== undefined) writeFileSync(path, next, "utf8");
      } finally { release(); }
    };
  ` : "";
  const firstScript = `
    import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
    import { dirname } from "node:path";
    import lockfile from "proper-lockfile";
    import { SettingsManager } from "@earendil-works/pi-coding-agent";
    const manager = SettingsManager.create(${JSON.stringify(cwd)}, ${JSON.stringify(agentDir)}, { projectTrusted: false });
    const storage = manager.storage;
    ${fixture}
    const withLock = storage.withLock.bind(storage);
    storage.withLock = (scope, edit) => withLock(scope, current => {
      writeSync(1, "snapshot\\n");
      while (!existsSync(${JSON.stringify(resumePath)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      return edit(current);
    });
    manager.setDefaultProvider("synthetic-provider"); await manager.flush();
    const errors = manager.drainErrors();
    if (errors.length) throw new Error("First SDK write failed: " + errors.map(item => item.error.message).join(", "));
  `;
  const secondScript = `
    import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
    import { dirname } from "node:path";
    import lockfile from "proper-lockfile";
    import { SettingsManager } from "@earendil-works/pi-coding-agent";
    writeSync(1, "started\\n");
    const manager = SettingsManager.create(${JSON.stringify(cwd)}, ${JSON.stringify(agentDir)}, { projectTrusted: false });
    const storage = manager.storage;
    ${fixture}
    manager.setDefaultModel("synthetic-model"); await manager.flush();
    const errors = manager.drainErrors();
    if (errors.length) throw new Error("Second SDK write failed: " + errors.map(item => item.error.message).join(", "));
  `;
  const launch = (script) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr += chunk; });
    return { child, exited: once(child, "exit"), stderr: () => stderr };
  };
  const waitOutput = async (process, expected) => {
    const [chunk] = await Promise.race([
      once(process.child.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
      process.exited.then(([code]) => { throw new Error(`SDK writer exited before ${expected}: ${code} ${process.stderr()}`); }),
    ]);
    assert.match(String(chunk), expected);
  };
  const waitExit = (item) => Promise.race([
    item.exited,
    once(AbortSignal.timeout(10_000), "abort").then(() => { throw new Error(`SDK writer did not exit: ${item.stderr()}`); }),
  ]);
  const first = launch(firstScript);
  let second;
  try {
    await waitOutput(first, /snapshot/);
    // No other process has started, so this isolated lock belongs to the first writer.
    const heldLocks = await Promise.all([".lock", ".write-lock"].map(suffix => lstat(`${settingsPath}${suffix}`).then(value => value.isDirectory(), error => {
      if (error.code === "ENOENT") return false;
      throw error;
    })));
    const lockedBeforeRead = heldLocks.some(Boolean);
    second = launch(secondScript);
    await waitOutput(second, /started/);
    // A correct writer holds the lock here; let the contender wait while the first finishes.
    if (lockedBeforeRead) await writeFile(resumePath, "resume");
    const [secondCode] = await waitExit(second);
    assert.equal(secondCode, 0, second.stderr());
    // The old SDK has not locked yet, so force the unsafe interleaving before resuming it.
    if (!lockedBeforeRead) await writeFile(resumePath, "resume");
    const [firstCode] = await waitExit(first);
    assert.equal(firstCode, 0, first.stderr());
    const result = JSON.parse(await readFile(settingsPath, "utf8"));
    await t.test("the first writer holds the settings lock before reading", () => assert.equal(lockedBeforeRead, true));
    await t.test("both independent SDK changes survive", () => assert.deepEqual(result, {
      defaultProvider: "synthetic-provider", defaultModel: "synthetic-model",
    }));
  } finally {
    await writeFile(resumePath, "resume");
    for (const item of [first, second]) {
      if (!item) continue;
      if (item.child.exitCode === null && item.child.signalCode === null) {
        const timer = setTimeout(() => item.child.kill("SIGKILL"), 2_000);
        timer.unref();
        item.child.kill();
        await item.exited.catch(() => {});
        clearTimeout(timer);
      } else await item.exited.catch(() => {});
    }
  }
}

test("opening SDK settings does not create absent configuration directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "reader-sdk-settings-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  const project = join(root, "project");
  await mkdir(project);
  assert.deepEqual(SettingsManager.create(project, agent, { projectTrusted: true }).drainErrors(), []);
  await assert.rejects(lstat(agent), { code: "ENOENT" });
  await assert.rejects(lstat(join(project, ".pi")), { code: "ENOENT" });
});

test("the concurrency harness allows an independent writer to wait for a lock", (t) => runScenario(t, true));
test("SDK writers preserve each other when settings.json is created concurrently", (t) => runScenario(t, false));
