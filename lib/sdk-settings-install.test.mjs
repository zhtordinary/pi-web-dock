import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const app = dirname(dirname(fileURLToPath(import.meta.url)));
const sdk = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))));
const script = join(app, "bin/patch-sdk-settings.mjs");
const manager = join(sdk, "dist/core/settings-manager.js");
const hash = async (file) => createHash("sha256").update(await readFile(file)).digest("hex");

test("SDK settings installation is repeatable without rewriting the installed implementation", async () => {
  const before = await hash(manager);
  await exec(process.execPath, [script], { cwd: app, timeout: 10_000 });
  assert.equal(await hash(manager), before);
});

test("SDK settings installation refuses a dependency shared outside the app", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "reader-sdk-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "bin"));
  await mkdir(join(root, "node_modules/@earendil-works"), { recursive: true });
  await copyFile(script, join(root, "bin/patch-sdk-settings.mjs"));
  await copyFile(join(app, "bin/reader-settings-lease.cjs"), join(root, "bin/reader-settings-lease.cjs"));
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await symlink(sdk, join(root, "node_modules/@earendil-works/pi-coding-agent"), process.platform === "win32" ? "junction" : "dir");
  const before = await hash(manager);
  await assert.rejects(exec(process.execPath, [join(root, "bin/patch-sdk-settings.mjs")], { cwd: root, timeout: 10_000 }), /shared outside this installation/);
  assert.equal(await hash(manager), before);
});
