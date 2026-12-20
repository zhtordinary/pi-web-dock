import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";

const source = await readFile(new URL("./model-runtime.ts", import.meta.url), "utf8");
const require = createRequire(import.meta.url);
const ts = require("typescript");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");

function runtimeFixture({ trusted, projectCwd = "/project", projectRefreshError } = {}) {
  const agentDir = "/agent";
  const calls = [];
  const invalidations = [];
  const refreshes = [];
  const sharedRuntime = { name: "shared", refresh: async (options) => refreshes.push(["shared", options]) };
  const projectRuntime = {
    name: "project",
    refresh: async (options) => {
      refreshes.push(["project", options]);
      if (projectRefreshError) throw projectRefreshError;
    },
  };
  const settingsManager = (cwd, currentAgentDir, options) => ({ cwd, agentDir: currentAgentDir, projectTrusted: options?.projectTrusted, getEnabledModels: () => [], getDefaultProvider: () => undefined, getDefaultModel: () => undefined });
  const sdk = {
    createAgentSessionServices: async (options) => {
      calls.push(options);
      const project = options.cwd === projectCwd;
      const runtime = project ? projectRuntime : sharedRuntime;
      const extensionRuntime = { invalidate: () => invalidations.push(runtime.name) };
      return {
        modelRuntime: runtime,
        settingsManager: options.settingsManager ?? settingsManager(options.cwd, options.agentDir, {}),
        resourceLoader: { getExtensions: () => ({ runtime: extensionRuntime }) },
      };
    },
    getAgentDir: () => agentDir,
    SettingsManager: { create: settingsManager },
  };
  const cjsModule = { exports: {} };
  const realRequire = require;
  const trust = { getProjectTrustStatus: () => ({ requiresTrust: true, trusted }) };
  new Function("require", "module", "exports", ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)((specifier) => {
    if (specifier === "@earendil-works/pi-coding-agent") return sdk;
    if (specifier === "./project-trust") return trust;
    if (specifier === "./cpa-responses-transport") return { installCpaTransport: () => {} };
    if (specifier === "./reader-child-extensions") return { createReaderChildExtensions: () => ({}) };
    if (specifier === "./key-serializer") return { serializeByKey: (_store, _queue, action) => action() };
    return realRequire(specifier);
  }, cjsModule, cjsModule.exports);
  globalThis.__piWebSharedModelRuntime = undefined;
  return { module: cjsModule.exports, calls, invalidations, refreshes, sharedRuntime, projectRuntime };
}

test("temporary runtime invalidates its own SDK extension state exactly once", async () => {
  let invalidations = 0;
  let transportBindings = 0;
  const runtime = {};
  const cjsModule = { exports: {} };
  new Function("require", "module", "exports", ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)((specifier) => specifier === "./cpa-responses-transport" ? {
    installCpaTransport: (value) => { assert.equal(value, runtime); transportBindings++; },
  } : specifier === "./reader-child-extensions" ? {
    createReaderChildExtensions: () => ({}),
  } : ({
    getAgentDir: () => "/tmp/synthetic-agent-dir",
    createAgentSessionServices: async () => ({
      modelRuntime: runtime,
      resourceLoader: { getExtensions: () => ({ runtime: { invalidate: () => { invalidations++; } } }) },
    }),
  }), cjsModule, cjsModule.exports);
  const created = await cjsModule.exports.createModelRuntimeWithExtensions();
  assert.equal(created, runtime);
  assert.equal(transportBindings, 1);
  cjsModule.exports.disposeModelRuntime({});
  assert.equal(invalidations, 0);
  cjsModule.exports.disposeModelRuntime(created);
  cjsModule.exports.disposeModelRuntime(created);
  assert.equal(invalidations, 1);
});

test("createReaderAgentSessionServices leaves Pi's native OpenAI providers untouched", async () => {
  let refreshed = false;
  const runtime = { refresh: async () => { refreshed = true; } };
  const cjsModule = { exports: {} };
  new Function("require", "module", "exports", ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)((specifier) => specifier === "./cpa-responses-transport" ? {
    installCpaTransport: () => {},
  } : specifier === "./reader-child-extensions" ? {
    createReaderChildExtensions: () => ({}),
  } : ({
    getAgentDir: () => "/tmp/synthetic-agent-dir",
    createAgentSessionServices: async () => ({ modelRuntime: runtime }),
  }), cjsModule, cjsModule.exports);

  await cjsModule.exports.createReaderAgentSessionServices({});
  assert.equal(refreshed, false);
});

test("shared read-only runtime joins concurrent builds and refreshes credentials", async () => {
  globalThis.__piWebSharedModelRuntime = undefined;
  let created = 0;
  let refreshes = 0;
  const runtime = {
    refresh: async (opts) => {
      assert.deepEqual(opts, { allowNetwork: false });
      refreshes += 1;
    },
  };
  const cjsModule = { exports: {} };
  new Function("require", "module", "exports", ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)((specifier) => specifier === "node:crypto" ? {
    randomUUID: () => "test-runtime",
  } : specifier === "./cpa-responses-transport" ? {
    installCpaTransport: () => {},
  } : specifier === "./key-serializer" ? {
    serializeByKey: (_storeKey, _queueKey, task) => task(),
  } : specifier === "./reader-child-extensions" ? {
    createReaderChildExtensions: () => ({}),
  } : ({
    getAgentDir: () => "/tmp/shared-agent-dir",
    createAgentSessionServices: async () => {
      created += 1;
      return {
        modelRuntime: runtime,
        resourceLoader: { getExtensions: () => ({ runtime: { invalidate: () => {} } }) },
      };
    },
  }), cjsModule, cjsModule.exports);

  const [first, second] = await Promise.all([
    cjsModule.exports.getModelRuntimeWithExtensions(),
    cjsModule.exports.getModelRuntimeWithExtensions(),
  ]);
  assert.equal(first, runtime);
  assert.equal(second, runtime);
  assert.equal(created, 1, "concurrent readers share one extension build");
  assert.equal(refreshes, 2, "each reader still refreshes the shared runtime offline");

  cjsModule.exports.invalidateModelRuntimeWithExtensions();
  await cjsModule.exports.getModelRuntimeWithExtensions();
  assert.equal(created, 2, "invalidating the entry rebuilds it on the next read");
  globalThis.__piWebSharedModelRuntime = undefined;
});

test("getModelRuntimeForCwd fails closed for untrusted project extensions and releases trusted cwd runtimes", async () => {
  const project = mkdtempSync(join(tmpdir(), "pi-web-model-runtime-project-"));
  const plain = mkdtempSync(join(tmpdir(), "pi-web-model-runtime-plain-"));
  mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
  writeFileSync(join(project, ".pi", "extensions", "fixture.ts"), "export default {};\n");
  try {
    const plainFixture = runtimeFixture({ trusted: true, projectCwd: plain });
    const plainLease = await plainFixture.module.getModelRuntimeForCwd(plain, "/agent");
    assert.equal(plainLease.modelRuntime, plainFixture.sharedRuntime);
    assert.equal(plainLease.projectExtensionsLoaded, false);
    assert.equal(plainFixture.calls[0].cwd, "/agent");
    plainLease.release();

    const untrustedFixture = runtimeFixture({ trusted: false, projectCwd: project });
    const sharedLease = await untrustedFixture.module.getModelRuntimeForCwd(project, "/agent");
    assert.equal(sharedLease.modelRuntime, untrustedFixture.sharedRuntime);
    assert.equal(sharedLease.projectExtensionsLoaded, false);
    assert.equal(untrustedFixture.calls[0].cwd, "/agent", "untrusted cwd must never become the extension loader cwd");
    sharedLease.release();
    assert.deepEqual(untrustedFixture.invalidations, []);

    const trustedFixture = runtimeFixture({ trusted: true, projectCwd: project });
    const reloadOptions = { resolveProjectTrust: async () => true };
    const projectLease = await trustedFixture.module.getModelRuntimeForCwd(project, "/agent", reloadOptions);
    assert.equal(projectLease.modelRuntime, trustedFixture.projectRuntime);
    assert.equal(projectLease.projectExtensionsLoaded, true);
    assert.equal(trustedFixture.calls[0].cwd, project);
    assert.equal(trustedFixture.calls[0].resourceLoaderReloadOptions, reloadOptions);
    assert.deepEqual(trustedFixture.refreshes, [["project", { allowNetwork: false }]]);
    projectLease.release();
    projectLease.release();
    assert.deepEqual(trustedFixture.invalidations, ["project"], "release is idempotent");
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(plain, { recursive: true, force: true });
  }
});

test("trusted cwd runtime releases its extension state when offline refresh rejects", async () => {
  const project = mkdtempSync(join(tmpdir(), "pi-web-model-runtime-refresh-failure-"));
  mkdirSync(join(project, ".pi", "extensions"), { recursive: true });
  writeFileSync(join(project, ".pi", "extensions", "fixture.ts"), "export default {};\n");
  try {
    const fixture = runtimeFixture({ trusted: true, projectCwd: project, projectRefreshError: new Error("offline refresh failed") });
    await assert.rejects(
      fixture.module.getModelRuntimeForCwd(project, "/agent"),
      /offline refresh failed/,
    );
    assert.deepEqual(fixture.invalidations, ["project"], "failed refresh must dispose the temporary extension runtime");
    fixture.module.disposeModelRuntime(fixture.projectRuntime);
    assert.deepEqual(fixture.invalidations, ["project"], "failed refresh must remove the cleanup lease");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("createReaderAgentSessionServices carries Reader child factories into normal sessions", async () => {
  const runtime = { refresh: async () => {} };
  const readerChildExtensions = { name: "reader-child-extensions" };
  let captured;
  const cjsModule = { exports: {} };
  new Function("require", "module", "exports", ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
  } }).outputText)((specifier) => specifier === "./cpa-responses-transport" ? {
    installCpaTransport: () => {},
  } : specifier === "./reader-child-extensions" ? {
    createReaderChildExtensions: (agentDir) => {
      assert.equal(agentDir, "/agent");
      return readerChildExtensions;
    },
  } : ({
    getAgentDir: () => "/tmp/synthetic-agent-dir",
    createAgentSessionServices: async (options) => {
      captured = options;
      return { modelRuntime: runtime };
    },
  }), cjsModule, cjsModule.exports);

  await cjsModule.exports.createReaderAgentSessionServices({
    cwd: "/work",
    agentDir: "/agent",
    resourceLoaderOptions: { extensionFactories: ["base"], noExtensions: true },
  });
  assert.equal(captured.resourceLoaderOptions.noExtensions, true);
  assert.deepEqual(captured.resourceLoaderOptions.extensionFactories, ["base"]);

  await cjsModule.exports.createReaderAgentSessionServices({
    cwd: "/work", agentDir: "/agent", resourceLoaderOptions: { extensionFactories: ["base"] },
  });
  assert.deepEqual(captured.resourceLoaderOptions.extensionFactories, ["base", readerChildExtensions]);

  await cjsModule.exports.createReaderAgentSessionServices({ cwd: "/work", agentDir: "/agent" });
  assert.deepEqual(captured.resourceLoaderOptions.extensionFactories, [readerChildExtensions]);
});
