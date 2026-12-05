import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const require = createRequire(import.meta.url);
const { acquireSettingsLease, settingsTarget } = require("../bin/reader-settings-lease.cjs");
const sdk = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));

test("the bundled Pi CLI waits for the same settings lease before saving", { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "reader-sdk-cli-lease-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  const project = join(root, "project");
  const settings = join(agent, "settings.json");
  const armed = join(root, "armed");
  const preload = join(root, "observe.mjs");
  await mkdir(agent); await mkdir(project);
  await writeFile(settings, "{}");
  const physicalSettings = settingsTarget(settings);
  const observedLockPaths = new Set([
    `${settings}.write-lock`, `${settings}.lock`,
    `${physicalSettings}.write-lock`, `${physicalSettings}.lock`,
  ]);
  await writeFile(join(agent, "models.json"), JSON.stringify({ providers: {
    fixture: { api: "openai-completions", baseUrl: "http://127.0.0.1:9", apiKey: "fixture", models: [{ id: "fixture" }] },
  } }));
  await writeFile(preload, `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = function(path, ...args) {
      if (${JSON.stringify([...observedLockPaths])}.includes(String(path)) && fs.existsSync(${JSON.stringify(armed)})) fs.writeSync(2, "settings-attempt\\n");
      return mkdir.call(this, path, ...args);
    };
    syncBuiltinESMExports();
  `);
  const fileUrl = (file) => {
    if (process.platform !== "win32") return pathToFileURL(file).href;
    const normalized = (file.startsWith("\\\\?\\") ? file.slice(4) : file).replaceAll("\\\\", "/");
    return `file:///${normalized.replace(/^\/+/, "")}`;
  };
  const cliEntry = fileUrl(join(sdk, "dist/bundle/cli.js"));
  const preloadEntry = process.platform === "win32" ? fileUrl(preload) : preload;
  const launcher = join(root, "launch-cli.mjs");
  await writeFile(launcher, `await import(${JSON.stringify(cliEntry)});\n`);
  const worker = spawn(process.execPath, ["--import", preloadEntry, launcher, "--mode", "rpc", "--no-session", "--no-extensions", "--offline"], {
    cwd: project,
    env: { PATH: process.env.PATH, HOME: root, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = once(worker, "exit");
  let stderr = "";
  let sawAttempt;
  const attempt = new Promise((resolve) => { sawAttempt = resolve; });
  worker.stderr.setEncoding("utf8");
  worker.stderr.on("data", (chunk) => { stderr += chunk; if (stderr.includes("settings-attempt")) sawAttempt(); });
  const lines = createInterface({ input: worker.stdout });
  const messages = lines[Symbol.asyncIterator]();
  async function response(id) {
    for (;;) {
      const { value, done } = await Promise.race([
        messages.next(),
        delay(10_000, undefined, { ref: false }).then(() => { throw new Error(`CLI response timed out: ${stderr}`); }),
      ]);
      if (done) throw new Error(`CLI exited before response: ${stderr}`);
      const message = JSON.parse(value);
      if (message.id === id) return message;
    }
  }
  let held;
  try {
    worker.stdin.write(`${JSON.stringify({ id: "ready", type: "get_state" })}\n`);
    assert.equal((await response("ready")).success, true);
    held = acquireSettingsLease(settings);
    await writeFile(armed, "armed");
    worker.stdin.write(`${JSON.stringify({ id: "update", type: "set_steering_mode", mode: "all" })}\n`);
    await Promise.race([attempt, delay(5_000, undefined, { ref: false }).then(() => { throw new Error(`CLI never attempted the settings lock: ${stderr}`); })]);
    await delay(200);
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), {});
    held.release(); held = undefined;
    assert.equal((await response("update")).success, true);
    for (let i = 0; i < 100; i++) {
      if (JSON.parse(await readFile(settings, "utf8")).steeringMode === "all") break;
      await delay(20);
    }
    assert.equal(JSON.parse(await readFile(settings, "utf8")).steeringMode, "all");
  } finally {
    held?.release();
    worker.stdin.end();
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    const timer = setTimeout(() => worker.kill("SIGKILL"), 2_000); timer.unref();
    await exited.catch(() => {});
    clearTimeout(timer);
    lines.close();
  }
});
