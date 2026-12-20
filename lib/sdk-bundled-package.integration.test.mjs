import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const app = dirname(dirname(fileURLToPath(import.meta.url)));
const sdk = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const hash = async (path) => createHash("sha256").update(await readFile(path)).digest("hex");

test("the npm tarball contains the app-owned SDK settings fix", { timeout: 90_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "reader-bundled-sdk-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const npm = process.env.npm_execpath;
  assert.ok(npm, "npm must identify the package manager running this test");
  const env = {
    PATH: process.env.PATH, HOME: root, XDG_CONFIG_HOME: root, CI: "1",
    NPM_CONFIG_USERCONFIG: join(root, "user.npmrc"), NPM_CONFIG_GLOBALCONFIG: join(root, "global.npmrc"),
    NPM_CONFIG_CACHE: join(root, "npm-cache"),
  };
  const packed = await exec(process.execPath, [npm, "pack", "--json", "--ignore-scripts", "--pack-destination", root], { cwd: app, env, timeout: 75_000, maxBuffer: 8 * 1024 * 1024 });
  const [result] = JSON.parse(packed.stdout);
  const native = result.files.filter((file) => /(?:\.node|spawn-helper|\/bin\/[^/]+-(?:linux|darwin|win32))$/.test(file.path));
  t.diagnostic(`packed=${result.size} unpacked=${result.unpackedSize} files=${result.files.length} nativeCandidates=${native.length}`);
  const entries = new Set(result.files.map((file) => file.path));
  assert.ok(entries.has("node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js"));
  assert.ok(entries.has("node_modules/@earendil-works/pi-coding-agent/dist/core/reader-settings-lease.cjs"));
  assert.ok(entries.has("bin/patch-sdk-images.mjs"));
  assert.ok(entries.has("bin/LICENSE.pi-subagents"));
  await exec("tar", ["-xzf", join(root, result.filename), "-C", root], { timeout: 30_000 });
  const unpacked = join(root, "package");
  assert.equal(await hash(join(unpacked, "node_modules/@earendil-works/pi-coding-agent/dist/core/settings-manager.js")), await hash(join(sdk, "dist/core/settings-manager.js")));
  await exec(process.execPath, [join(unpacked, "bin/patch-sdk-settings.mjs")], { cwd: unpacked, env, timeout: 10_000 });
  await exec(process.execPath, [join(unpacked, "bin/patch-sdk-images.mjs")], { cwd: unpacked, env, timeout: 10_000 });
});
