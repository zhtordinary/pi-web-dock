import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { createEventBus, DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";

function expandHomePrefix(value, homeDir) {
  if (value === "~") return homeDir;
  if (value.startsWith("~/")) return join(homeDir, value.slice(2));
  return value;
}

function packageIdentityName(source, agentDir) {
  if (typeof source !== "string" || !source) return null;
  if (source.startsWith("npm:")) {
    const spec = source.slice(4);
    const at = spec.startsWith("@") ? spec.indexOf("@", spec.indexOf("/") + 1) : spec.indexOf("@");
    return at > 0 ? spec.slice(0, at) : spec;
  }
  if (source.startsWith("https://") || source.startsWith("git:")) return null;
  const resolved = expandHomePrefix(source, dirname(agentDir));
  const manifestPath = join(resolved, "package.json");
  try { return JSON.parse(readFileSync(manifestPath, "utf8")).name ?? null; }
  catch { return null; }
}

test("real SDK resource loader conflict diagnostics from duplicate extensions do not falsely block archive barrier", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reader-sdk-conflict-"));
  const agentDir = join(root, "agent"), project = join(root, "project");
  const localPkg = join(root, "local/session-recap-title"), dupPkg = join(root, "npm/session-recap-title");
  mkdirSync(agentDir, { recursive: true }); mkdirSync(project, { recursive: true });
  mkdirSync(localPkg, { recursive: true }); mkdirSync(dupPkg, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const extCode = `export default function (pi) {
    pi.registerFlag("recap-disable", { type: "boolean", default: false });
    pi.events.on("pi-web:archive-barrier:v1", (event) => {
      event.replies.push({ participant: "session-recap-title", status: "ready" });
    });
  }`;
  for (const dir of [localPkg, dupPkg]) {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "session-recap-title", version: "1.0.0", pi: { extensions: ["./index.ts"] } }));
    writeFileSync(join(dir, "index.ts"), extCode);
  }
  const bus = createEventBus();
  const loader = new DefaultResourceLoader({
    cwd: project,
    agentDir,
    eventBus: bus,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    settingsManager: SettingsManager.inMemory({ packages: [localPkg, dupPkg] }),
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.equal(extensions.length, 2);
  assert.ok(errors.some((e) => e.path.includes("session-recap-title") && e.error.includes("conflicts with")), "SDK must emit duplicate conflict error");
  const { requestArchiveBarrier } = await createJiti(import.meta.url).import("./session-archive-barrier.ts");
  const observed = requestArchiveBarrier({ bus, extensions, errors, action: "prepare", operationId: "archive-dup-1", sessionId: "session-1" });
  assert.deepEqual(observed, { participant: "session-recap-title", status: "ready" });
});

function identity(agentDir, name) {
  const entry = join(agentDir, "packages", name), root = realpathSync(entry);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(manifest.name, name);
  const hash = createHash("sha256");
  const walk = (dir, prefix = "") => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      // Package checkouts may retain repository CI metadata; it is not runtime package content.
      assert.ok((item.name === ".github" || !item.name.startsWith(".")) && item.name !== "node_modules" && !/(credential|secret|token|password|\.pem$|\.key$)/i.test(item.name), `unexpected private or dependency entry: ${item.name}`);
      const path = join(dir, item.name), rel = prefix ? `${prefix}/${item.name}` : item.name;
      const info = lstatSync(path);
      assert.ok(!info.isSymbolicLink(), `package source changed: ${rel}`);
      if (info.isDirectory()) walk(path, rel);
      else {
        assert.ok(info.isFile() && info.nlink === 1, `invalid package source: ${rel}`);
        hash.update(rel).update("\0").update(readFileSync(path)).update("\0");
      }
    }
  };
  walk(root);
  return { root, version: manifest.version, digest: hash.digest("hex"), entry: realpathSync(entry) };
}

test("the currently installed recap and suggester guards have no duplicate declarations and interoperate with Reader", {
  timeout: 30_000,
  skip: process.env.READER_TEST_PI_AGENT_DIR ? false : "requires the controlled current Pi installation",
}, async (t) => {
  const agentDir = process.env.READER_TEST_PI_AGENT_DIR;
  assert.ok(agentDir && isAbsolute(agentDir));
  const settingsPath = join(agentDir, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  const declaredNames = new Map();
  for (const entry of settings.packages ?? []) {
    const source = typeof entry === "string" ? entry : entry?.source;
    const pkgName = packageIdentityName(source, agentDir);
    if (!pkgName) continue;
    const list = declaredNames.get(pkgName) ?? [];
    list.push(source);
    declaredNames.set(pkgName, list);
  }
  for (const [pkgName, sources] of declaredNames) {
    assert.equal(sources.length, 1, `Duplicate Pi package declaration for ${pkgName} in ${settingsPath}: ${sources.join(", ")}`);
  }
  const npmManifestPath = join(agentDir, "npm", "package.json");
  const npmDeps = JSON.parse(readFileSync(npmManifestPath, "utf8")).dependencies ?? {};
  for (const localName of ["session-recap-title", "pi-session-recap-title", "pi-prompt-suggester", "pi-image-generation"]) {
    assert.equal(Object.hasOwn(npmDeps, localName), false, `${localName} must not be duplicated in ${npmManifestPath} alongside local package`);
  }

  // The managed Recap package may be renamed for public distribution while keeping its Reader protocol and config directory.
  const recapName = ["session-recap-title", "pi-session-recap-title"].find((name) => {
    try { realpathSync(join(agentDir, "packages", name)); return true; } catch { return false; }
  });
  assert.ok(recapName, `No managed Recap package found under ${join(agentDir, "packages")}`);
  const names = [recapName, "pi-prompt-suggester"];
  const before = names.map(name => identity(agentDir, name));
  const runtime = realpathSync(join(agentDir, "../../.local/share/pi-web-reader/current"));
  const dist = join(runtime, "node_modules/@earendil-works/pi-coding-agent/dist");
  const alias = {
    "@earendil-works/pi-ai/compat": join(dist, "core/extensions/pi-ai-extension-view.js"),
    "@earendil-works/pi-ai": join(dist, "core/extensions/pi-ai-extension-view.js"),
    "@earendil-works/pi-coding-agent": join(dist, "index.js"),
    "@earendil-works/pi-tui": join(runtime, "node_modules/@earendil-works/pi-tui/dist/index.js"),
    "@earendil-works/pi-agent-core": join(runtime, "node_modules/@earendil-works/pi-agent-core/dist/index.js"),
  };
  const jiti = createJiti(import.meta.url, { alias, moduleCache: false, fsCache: false });
  const root = mkdtempSync(join(tmpdir(), "reader-current-archive-guards-"));
  const previousAgent = process.env.PI_CODING_AGENT_DIR, previousReceipts = process.env.PI_WEB_CONTROL_RECEIPT_ROOT;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent"); delete process.env.PI_WEB_CONTROL_RECEIPT_ROOT;
  mkdirSync(process.env.PI_CODING_AGENT_DIR); const project = join(root, "project"); mkdirSync(project);
  const sessionFile = join(root, "session.jsonl");
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "session-1", cwd: project, timestamp: "2026-01-01T00:00:00Z" })}\n`);
  t.after(() => {
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgent;
    if (previousReceipts === undefined) delete process.env.PI_WEB_CONTROL_RECEIPT_ROOT; else process.env.PI_WEB_CONTROL_RECEIPT_ROOT = previousReceipts;
    rmSync(root, { recursive: true, force: true });
  });

  // Load the real installed guard/image packages via DefaultResourceLoader to catch SDK load/conflict errors.
  const trackedPackageNames = new Set(["session-recap-title", "pi-session-recap-title", "pi-prompt-suggester", "pi-image-generation"]);
  const trackedSources = (settings.packages ?? [])
    .map((entry) => typeof entry === "string" ? entry : entry?.source)
    .filter((source) => typeof source === "string" && trackedPackageNames.has(packageIdentityName(source, agentDir) ?? ""))
    .map((source) => expandHomePrefix(source, dirname(agentDir)));
  const sdkBus = createEventBus();
  const realLoader = new DefaultResourceLoader({
    cwd: project,
    agentDir,
    eventBus: sdkBus,
    noExtensions: false,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    settingsManager: SettingsManager.inMemory({ packages: trackedSources }),
  });
  await realLoader.reload();
  const loaded = realLoader.getExtensions();
  const relevantErrors = loaded.errors.filter((error) => [...trackedPackageNames].some((name) => error.path.includes(name)));
  assert.deepEqual(relevantErrors, [], `unexpected SDK extension errors: ${JSON.stringify(relevantErrors)}`);

  const paths = [join(before[0].root, "index.ts"), join(before[1].root, "src/index.ts")];
  for (let i = 0; i < paths.length; i++) {
    const rel = relative(before[i].root, paths[i]);
    assert.ok(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  }
  const [recap, suggester] = await Promise.all(paths.map(path => jiti.import(path)));
  assert.equal(recap.ARCHIVE_GUARD_PROTOCOL, "session-recap-title:archive-guard:v1");
  assert.equal(suggester.ARCHIVE_GUARD_PROTOCOL, "pi-prompt-suggester:archive-guard:v1");
  const { requestArchiveBarrier } = await createJiti(import.meta.url).import("./session-archive-barrier.ts");
  const bus = createEventBus();
  const handlers = names.map(() => ({}));
  const makePi = h => ({ events: bus, on(name, fn) { h[name] = fn; }, registerFlag() {}, registerCommand() {}, registerShortcut() {},
    getFlag() {}, getThinkingLevel: () => "off", getSessionName() {}, setSessionName() { throw new Error("unexpected title"); },
    appendEntry() { throw new Error("unexpected paid work or session write"); }, sendMessage() {} });
  recap.default(makePi(handlers[0])); suggester.default(makePi(handlers[1]));
  const manager = { getSessionId: () => "session-1", getSessionFile: () => sessionFile, getHeader: () => ({ id: "session-1" }),
    getEntries: () => [], getBranch: () => [], getLeafId: () => null, getCwd: () => project };
  const ctx = { cwd: project, hasUI: false, sessionManager: manager };
  for (const h of handlers) await h.session_start({}, ctx);
  assert.throws(() => acquireSessionLifecycleLease(process.env.PI_CODING_AGENT_DIR, "session-1", "exclusive"), { code: "ELOCKED" });
  const shared = acquireSessionLifecycleLease(process.env.PI_CODING_AGENT_DIR, "session-1", "shared"); shared();
  const input = { bus, extensions: paths.map(path => ({ path })), errors: [], operationId: "archive-1", sessionId: "session-1" };
  assert.equal(requestArchiveBarrier({ ...input, action: "prepare" }).status, "ready");
  assert.equal(requestArchiveBarrier({ ...input, action: "release" }).status, "ready");
  for (const h of handlers) await h.session_shutdown({}, ctx);
  const exclusive = acquireSessionLifecycleLease(process.env.PI_CODING_AGENT_DIR, "session-1", "exclusive"); exclusive();
  assert.deepEqual(names.map(name => identity(agentDir, name)), before, "installed plugin changed during the test");
  assert.equal(realpathSync(join(agentDir, "../../.local/share/pi-web-reader/current")), runtime);
  console.log(`Current archive guards: ${names.map((name, i) => `${name}@${before[i].version}:${before[i].digest}`).join(" ")}`);
});
