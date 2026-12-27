import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../.github/scripts/prepare-npm-release.mjs", import.meta.url));
const name = "@zhtordinary/pi-web-dock";

function fixture(t, { env = {}, manifest = {}, lockVersion = "0.25.1" } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "reader-npm-version-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const source = { name, version: "0.25.1", piWebReaderVersion: "0.25.0", description: "fixture" };
  Object.assign(source, manifest);
  if (source.piWebReaderVersion === undefined) delete source.piWebReaderVersion;
  const lock = { name, version: lockVersion, packages: { "": { name, version: lockVersion } } };
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(source, null, 2)}\n`);
  writeFileSync(join(cwd, "package-lock.json"), `${JSON.stringify(lock, null, 2)}\n`);
  const result = spawnSync(process.execPath, [script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "zhtordinary/pi-web-dock", GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: "v0.25.1", ...env },
  });
  if (result.error) throw result.error;
  return { cwd, source, lock, result };
}

test("public release version matches tag, lock and upstream Reader version without rewriting files", (t) => {
  const { cwd, source, lock, result } = fixture(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")), source);
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")), lock);
  assert.match(result.stdout, /Reader 0\.25\.0; npm distribution 0\.25\.1/);
  const ahead = fixture(t, { env: { GITHUB_REF_NAME: "v0.25.2" }, manifest: { version: "0.25.2" }, lockVersion: "0.25.2" });
  assert.equal(ahead.result.status, 0, ahead.result.stderr);
});

test("invalid release context or inconsistent public/private version does not modify files", (t) => {
  const cases = [
    { env: { GITHUB_ACTIONS: "false" } },
    { env: { GITHUB_REPOSITORY: "someone/else" } },
    { env: { GITHUB_REF_TYPE: "branch" } },
    { env: { GITHUB_REF_NAME: "npm-v0.25.1" } },
    { env: { GITHUB_REF_NAME: "v0.25.01" } },
    { env: { GITHUB_REF_NAME: "v0.25.1-beta" } },
    { env: { GITHUB_REF_NAME: "v0.25.2" } },
    { manifest: { name: "other" } },
    { manifest: { piWebReaderVersion: undefined } },
    { manifest: { piWebReaderVersion: "0.26.0" } },
    { manifest: { piWebReaderVersion: "0.25.2" } },
    { lockVersion: "0.24.0" },
  ];
  for (const candidate of cases) {
    const { cwd, source, lock, result } = fixture(t, candidate);
    assert.equal(result.status, 1, JSON.stringify(candidate));
    assert.match(result.stderr, /An exact pi-web-dock release tag is required|Public package, lock, tag and Reader version must agree|Public version must share the upstream minor/);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")), source);
    assert.deepEqual(JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8")), lock);
  }
});
