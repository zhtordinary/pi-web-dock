import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, symlink, link, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { realpathSync, renameSync } from "node:fs";
import test from "node:test";

const require = createRequire(import.meta.url);
const leasePath = require.resolve("../bin/reader-settings-lease.cjs");
const { acquireSettingsLease, settingsTarget, withSdkSettingsLease } = require(leasePath);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "reader-settings-lease-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function child(script) {
  const worker = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  worker.stderr.setEncoding("utf8");
  worker.stderr.on("data", (chunk) => { stderr += chunk; });
  return { process: worker, exited: once(worker, "exit"), stderr: () => stderr };
}

async function output(item, expected) {
  const [chunk] = await Promise.race([
    once(item.process.stdout, "data", { signal: AbortSignal.timeout(10_000) }),
    item.exited.then(([code]) => { throw new Error(`Writer exited before ${expected}: ${code} ${item.stderr()}`); }),
  ]);
  assert.match(String(chunk), expected);
}

test("independent writers lock before reading an initially absent settings file", async (t) => {
  const root = await fixture(t);
  const file = join(root, "settings.json");
  const resume = join(root, "resume");
  const first = child(`
    const fs = require("node:fs");
    const { withSdkSettingsLease } = require(${JSON.stringify(leasePath)});
    withSdkSettingsLease(${JSON.stringify(file)}, raw => {
      fs.writeSync(1, "snapshot\\n");
      while (!fs.existsSync(${JSON.stringify(resume)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      return JSON.stringify({ ...JSON.parse(raw || "{}"), first: true });
    });
  `);
  let second;
  try {
    await output(first, /snapshot/);
    assert.equal((await readFile(`${file}.write-lock/owner.json`, "utf8")).includes('"pid"'), true);
    second = child(`
      const fs = require("node:fs");
      const { withSdkSettingsLease } = require(${JSON.stringify(leasePath)});
      fs.writeSync(1, "attempt\\n");
      withSdkSettingsLease(${JSON.stringify(file)}, raw => JSON.stringify({ ...JSON.parse(raw || "{}"), second: true }));
    `);
    await output(second, /attempt/);
    await writeFile(resume, "resume");
    const [firstCode] = await first.exited;
    const [secondCode] = await second.exited;
    assert.equal(firstCode, 0, first.stderr());
    assert.equal(secondCode, 0, second.stderr());
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { first: true, second: true });
  } finally {
    for (const item of [first, second]) {
      if (!item) continue;
      if (item.process.exitCode === null && item.process.signalCode === null) item.process.kill();
      await item.exited.catch(() => {});
    }
  }
});

test("file and directory aliases use the physical plugin-compatible lease", async (t) => {
  const root = await fixture(t);
  const physicalDir = join(root, "physical");
  const aliasDir = join(root, "alias");
  const physical = join(physicalDir, "settings.json");
  const alias = join(aliasDir, "settings.json");
  await mkdir(physicalDir); await mkdir(aliasDir);
  await writeFile(physical, "{}");
  await symlink(physical, alias);
  assert.equal(settingsTarget(alias), realpathSync.native(alias));
  const held = acquireSettingsLease(alias);
  try {
    assert.throws(() => acquireSettingsLease(physical), { code: "ELOCKED" });
    assert.equal(held.target, physical);
  } finally { held.release(); }
  withSdkSettingsLease(alias, () => '{"ok":true}');
  assert.deepEqual(JSON.parse(await readFile(physical, "utf8")), { ok: true });
});

test("an external replacement detected before commit is not overwritten", async (t) => {
  const root = await fixture(t);
  const file = join(root, "settings.json");
  const replacement = join(root, "replacement");
  await writeFile(file, "{}");
  await writeFile(replacement, '{"external":true}');
  assert.throws(() => withSdkSettingsLease(file, () => {
    renameSync(replacement, file);
    return '{"clobbered":true}';
  }), /target changed before write/);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { external: true });
});

test("hard links and unknown lock owners fail without changing settings", async (t) => {
  const root = await fixture(t);
  const file = join(root, "settings.json");
  const alias = join(root, "hard-link.json");
  await writeFile(file, '{"keep":true}');
  await link(file, alias);
  assert.throws(() => acquireSettingsLease(file), { code: "ESTATEALIAS" });
  assert.equal(await readFile(file, "utf8"), '{"keep":true}');
  const other = join(root, "other.json");
  await mkdir(`${other}.write-lock`);
  await writeFile(`${other}.write-lock/owner.json`, "{}");
  assert.throws(() => acquireSettingsLease(other), { code: "ELOCKED" });
  assert.equal(await readFile(`${other}.write-lock/owner.json`, "utf8"), "{}");
});
