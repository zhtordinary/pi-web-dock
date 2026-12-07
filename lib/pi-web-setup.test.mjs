import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { getSetupHelpText, parseSetupOptions, registerPackages, setupProfile } = require("../bin/pi-web-setup.js");
const { getPublicProfile } = require("../bin/public-agent-profile.cjs");
const cliPath = fileURLToPath(new URL("../bin/pi-web.js", import.meta.url));

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-web-setup-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const settingsPath = join(root, "settings.json");
  const installed = new Map();
  const profile = getPublicProfile("full");
  const settings = () => JSON.parse(readFileSync(settingsPath, "utf8"));
  writeFileSync(settingsPath, JSON.stringify({ packages: [], fixtureMarker: "preserve" }));
  const manager = {
    listConfiguredPackages() {
      return settings().packages.map((entry) => {
        const source = typeof entry === "string" ? entry : entry.source;
        const spec = profile.find((item) => source === item.source || source === `npm:${item.name}`);
        return { source, scope: "user", installedPath: spec ? installed.get(spec.name) : source.startsWith("npm:") ? undefined : join(root, source) };
      });
    },
    getInstalledPath(source) {
      return installed.get(profile.find((item) => item.source === source)?.name);
    },
    async install() { throw new Error("must not install into the existing package tree"); },
  };
  const settingsManager = { drainErrors: () => [], getGlobalSettings: settings };
  const installPackage = async (spec) => {
    const stage = mkdtempSync(join(root, "isolated-"));
    const installedPath = join(stage, "npm", "node_modules", ...spec.name.split("/"));
    mkdirSync(installedPath, { recursive: true });
    writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: spec.name, version: spec.version }));
    return { stage, installedPath };
  };
  const options = { profile: "full", agentDir: root, manager, settingsManager, installPackage, confirm: async () => true, log: () => {} };
  return { root, settingsPath, settings, installed, profile, options };
}

function seed(f, spec, version = spec.version, configure = true) {
  const installedPath = join(f.root, "npm", "node_modules", ...spec.name.split("/"));
  mkdirSync(installedPath, { recursive: true });
  writeFileSync(join(installedPath, "package.json"), JSON.stringify({ name: spec.name, version }));
  f.installed.set(spec.name, installedPath);
  if (configure) {
    const settings = f.settings();
    settings.packages.push(spec.source);
    writeFileSync(f.settingsPath, JSON.stringify(settings));
  }
}

test("dispatches and parses setup help", () => {
  const help = spawnSync(process.execPath, [cliPath, "setup", "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /setup --profile <name>/);
  assert.deepEqual(parseSetupOptions(["--profile", "full"]), { help: false, profile: "full" });
  assert.match(getSetupHelpText(), /after confirmation/);
  assert.throws(() => parseSetupOptions([]), /Missing required option/);
});

test("reuses matching configured packages without prompting or writing", async (t) => {
  const f = fixture(t);
  for (const spec of f.profile) seed(f, spec);
  const before = readFileSync(f.settingsPath, "utf8");
  const result = await setupProfile({ ...f.options, confirm: async () => { throw new Error("unexpected prompt"); } });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.installed, []);
  assert.equal(result.reused.length, f.profile.length);
  assert.equal(readFileSync(f.settingsPath, "utf8"), before);
});

test("installs only missing packages in isolation and preserves unrelated packages", async (t) => {
  const f = fixture(t);
  for (const spec of f.profile.slice(0, -1)) seed(f, spec);
  const sentinel = join(f.root, "npm", "node_modules", "existing-plugin", "index.js");
  mkdirSync(dirname(sentinel), { recursive: true });
  writeFileSync(sentinel, "existing user plugin");
  const result = await setupProfile(f.options);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.installed, [f.profile.at(-1).name]);
  assert.equal(readFileSync(sentinel, "utf8"), "existing user plugin");
  assert.equal(f.settings().fixtureMarker, "preserve");
  assert.deepEqual(f.settings().packages.slice(0, -1), f.profile.slice(0, -1).map((spec) => spec.source));
  assert.equal(typeof f.settings().packages.at(-1).source, "string");
});

test("cancelling before installation leaves settings unchanged", async (t) => {
  const f = fixture(t);
  const before = readFileSync(f.settingsPath, "utf8");
  const result = await setupProfile({ ...f.options, confirm: async () => false, installPackage: async () => { throw new Error("unexpected install"); } });
  assert.equal(result.exitCode, 1);
  assert.equal(result.cancelled, true);
  assert.equal(readFileSync(f.settingsPath, "utf8"), before);
});

test("rejects a conflict before confirmation, installation, or settings changes", async (t) => {
  const f = fixture(t);
  seed(f, f.profile[0], "0.0.1");
  const before = readFileSync(f.settingsPath, "utf8");
  const result = await setupProfile({ ...f.options, confirm: async () => { throw new Error("unexpected prompt"); } });
  assert.equal(result.exitCode, 2);
  assert.deepEqual(result.conflicts, [f.profile[0].name]);
  assert.equal(readFileSync(f.settingsPath, "utf8"), before);
});

test("replaces a missing configured source while preserving its resource filters", async (t) => {
  const f = fixture(t);
  const first = f.profile[0];
  writeFileSync(f.settingsPath, JSON.stringify({ packages: [{ source: first.source, extensions: ["index.ts"] }] }));
  const result = await setupProfile(f.options);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(f.settings().packages[0].extensions, ["index.ts"]);
  assert.notEqual(f.settings().packages[0].source, first.source);
});

test("preserves concurrent changes to the package list", async (t) => {
  const f = fixture(t);
  const expected = JSON.stringify([]);
  writeFileSync(f.settingsPath, JSON.stringify({ packages: ["npm:existing@1.0.0"], fixtureMarker: "keep" }));
  await assert.rejects(registerPackages(f.root, expected, [{ source: "npm:new@1.0.0" }]), /changed during setup/);
  assert.deepEqual(f.settings(), { packages: ["npm:existing@1.0.0"], fixtureMarker: "keep" });
});

test("cleans isolated installs when a later package fails", async (t) => {
  const f = fixture(t);
  let firstStage;
  let calls = 0;
  const installPackage = async (spec, context) => {
    if (++calls === 2) throw new Error("simulated install failure");
    const result = await f.options.installPackage(spec, context);
    firstStage = result.stage;
    return result;
  };
  await assert.rejects(setupProfile({ ...f.options, installPackage }), /simulated install failure/);
  assert.equal(existsSync(firstStage), false);
  assert.deepEqual(f.settings().packages, []);
});

test("real Pi manager keeps unrelated npm files and loads only extension packages", async (t) => {
  if (process.platform === "win32") return t.skip("fixture npm executable uses a POSIX shebang");
  const root = mkdtempSync(join(tmpdir(), "pi-web-setup-integration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const npmRoot = join(agentDir, "npm");
  const existing = join(npmRoot, "node_modules", "user-plugin");
  const bin = join(root, "bin");
  mkdirSync(existing, { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(existing, "package.json"), JSON.stringify({ name: "user-plugin", version: "1.0.0" }));
  writeFileSync(join(existing, "sentinel"), "do not remove");
  writeFileSync(join(npmRoot, "package.json"), JSON.stringify({ name: "fixture", private: true }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:user-plugin@1.0.0"], fixtureMarker: "keep" }));
  const npmScript = `#!${process.execPath}\n` + String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "root") { console.log(path.join(process.env.HOME, "global-empty")); process.exit(0); }
if (args[0] !== "install") throw new Error("unexpected npm invocation");
const spec = args[1];
const at = spec.lastIndexOf("@");
const name = spec.slice(0, at), version = spec.slice(at + 1);
const prefix = args[args.indexOf("--prefix") + 1];
fs.appendFileSync(path.join(process.env.HOME, "npm-installs"), prefix + "\\n");
fs.rmSync(path.join(prefix, "node_modules"), { recursive: true, force: true });
const dest = path.join(prefix, "node_modules", ...name.split("/"));
fs.mkdirSync(dest, { recursive: true });
const plugin = name !== "sharp" && name !== "undici";
fs.writeFileSync(path.join(dest, "package.json"), JSON.stringify({ name, version, type: "module", ...(plugin ? { pi: { extensions: ["index.js"] } } : {}) }));
fs.writeFileSync(path.join(dest, "index.js"), plugin ? "export default function() {}" : "throw new Error('runtime library loaded as an extension')");
`;
  writeFileSync(join(bin, "npm"), npmScript, { mode: 0o755 });
  const env = { ...process.env, HOME: root, PI_CODING_AGENT_DIR: agentDir, PATH: `${bin}:${process.env.PATH}`, PI_OFFLINE: "1" };
  const run = (input) => spawnSync(process.execPath, [cliPath, "setup", "--profile", "full"], { env, cwd: root, input, encoding: "utf8", timeout: 60_000 });
  const first = run("yes\n");
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(readFileSync(join(existing, "sentinel"), "utf8"), "do not remove");
  const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
  assert.equal(settings.fixtureMarker, "keep");
  assert.ok(settings.packages.includes("npm:user-plugin@1.0.0"));
  const calls = readFileSync(join(root, "npm-installs"), "utf8");
  const second = run("");
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(readFileSync(join(root, "npm-installs"), "utf8"), calls);
  const sdk = await import("@earendil-works/pi-coding-agent");
  const settingsManager = sdk.SettingsManager.create(root, agentDir, { projectTrusted: false });
  const loader = new sdk.DefaultResourceLoader({ cwd: root, agentDir, settingsManager, noContextFiles: true });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 6);
  result.runtime.invalidate();
});
