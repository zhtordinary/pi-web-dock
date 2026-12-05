import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { createJiti } from "jiti";

const { readGlobalSettings, updateGlobalSettings } = await createJiti(import.meta.url).import("./global-settings-file.ts");

test("updates a linked project settings file without changing its mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-settings-linked-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shared = join(dir, "shared.json");
  const link = join(dir, "project", "settings.json");
  await mkdir(join(dir, "project"));
  await writeFile(shared, "{}\n");
  await chmod(shared, 0o644);
  try { await symlink(shared, link); } catch (error) {
    if (error?.code === "EPERM") return t.skip("Creating symbolic links requires additional privileges");
    throw error;
  }
  await updateGlobalSettings(link, (value) => { value.changed = true; }, () => shared, true);
  assert.deepEqual(JSON.parse(await readFile(shared, "utf8")), { changed: true });
  if (process.platform !== "win32") assert.equal((await stat(shared)).mode & 0o777, 0o644);
});

test("a Reader write preserves an SDK write through another settings-file alias", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-settings-sdk-alias-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const readerDir = join(dir, "reader"); const sdkDir = join(dir, "sdk");
  await mkdir(readerDir); await mkdir(sdkDir);
  const physical = join(dir, "settings.json");
  await writeFile(physical, "{}");
  try {
    await symlink(physical, join(readerDir, "settings.json"));
    await symlink(physical, join(sdkDir, "settings.json"));
  } catch (error) {
    if (error?.code === "EPERM") return t.skip("Creating symbolic links requires additional privileges");
    throw error;
  }
  let release; let entered;
  const inside = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const readerWrite = updateGlobalSettings(join(readerDir, "settings.json"), async settings => {
    entered(); await gate; settings.steeringMode = "all";
  });
  try {
    await inside;
    const script = `
      import { writeSync } from "node:fs";
      import { SettingsManager } from "@earendil-works/pi-coding-agent";
      writeSync(1, "started\\n");
      const manager = SettingsManager.create(${JSON.stringify(dir)}, ${JSON.stringify(sdkDir)}, { projectTrusted: false });
      manager.setDefaultModel("synthetic-model"); await manager.flush();
      const errors = manager.drainErrors(); if (errors.length) throw new Error("SDK write failed");
    `;
    const sdk = spawn(process.execPath, ["--input-type=module", "-e", script], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = ""; sdk.stderr.setEncoding("utf8"); sdk.stderr.on("data", chunk => { stderr += chunk; });
    const exited = once(sdk, "exit");
    try {
      const [started] = await once(sdk.stdout, "data", { signal: AbortSignal.timeout(10_000) });
      assert.match(String(started), /started/);
      release();
      await readerWrite;
      const [code] = await Promise.race([exited, once(AbortSignal.timeout(10_000), "abort").then(() => { throw new Error("SDK writer timed out"); })]);
      assert.equal(code, 0, stderr);
    } finally {
      release();
      if (sdk.exitCode === null && sdk.signalCode === null) sdk.kill("SIGKILL");
      await exited.catch(() => {});
    }
    assert.deepEqual(JSON.parse(await readFile(physical, "utf8")), { defaultModel: "synthetic-model", steeringMode: "all" });
  } finally { release?.(); await readerWrite.catch(() => {}); }
});

test("an external replacement during an async edit is preserved", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-settings-external-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "settings.json");
  const replacement = join(dir, "incoming");
  await writeFile(path, "{}");
  await writeFile(replacement, '{"external":true}');
  await assert.rejects(updateGlobalSettings(path, async (settings) => {
    await rename(replacement, path);
    settings.shouldNotOverwrite = true;
  }), /target changed before write/);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { external: true });
});

test("invalid settings report the authorized path without exposing contents or overwriting", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-settings-parse-test-"));
  t.after(() => rm(dir, { recursive: true }));
  const path = join(dir, "settings.json");
  for (const [original, errorType] of [['{"example":"SYNTHETIC_SECRET",}', SyntaxError], ['[]', Error]]) {
    await writeFile(path, original);
    for (const operation of [() => readGlobalSettings(path, value => value), () => updateGlobalSettings(path, value => { value.test = true; })]) {
      await assert.rejects(operation, error => {
        assert.equal(error.constructor, errorType);
        assert.ok(error.message.includes(realpathSync.native(path)));
        assert.doesNotMatch(error.message, /SYNTHETIC_SECRET/);
        return true;
      });
      assert.equal(await readFile(path, "utf8"), original);
    }
  }
});
