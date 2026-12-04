import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import test from "node:test";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { acquireSessionLifecycleLease } from "../bin/session-lifecycle-lease.cjs";

function identity(agentDir, name) {
  const entry = join(agentDir, "packages", name), root = realpathSync(entry);
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(manifest.name, name);
  const hash = createHash("sha256");
  const walk = (dir, prefix = "") => {
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      assert.ok(!item.name.startsWith(".") && item.name !== "node_modules" && !/(credential|secret|token|password|\.pem$|\.key$)/i.test(item.name), `unexpected private or dependency entry: ${item.name}`);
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

test("the currently installed recap and suggester guards interoperate with Reader", {
  timeout: 30_000,
  skip: process.env.READER_TEST_PI_AGENT_DIR ? false : "requires the controlled current Pi installation",
}, async (t) => {
  const agentDir = process.env.READER_TEST_PI_AGENT_DIR;
  assert.ok(agentDir && isAbsolute(agentDir));
  const names = ["session-recap-title", "pi-prompt-suggester"];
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
