import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";

const require = createRequire(import.meta.url);
const { PREVIEW_PROPS, PREVIEW_SECRET_KEYS, PRERENDER_MANIFEST, rotatePreviewSecrets } = require("../bin/rotate-preview-secrets.js");
const { startPiWeb } = require("../bin/pi-web.js");

function createInstallFixture(label) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `pi-web-preview-${label}-`)));
  const installRoot = path.join(root, "install");
  const releases = path.join(installRoot, "releases");
  const release = path.join(releases, "release-1");
  const nextDir = path.join(release, ".next");
  const selector = path.join(installRoot, "preview-30142");
  fs.mkdirSync(nextDir, { recursive: true });
  fs.mkdirSync(installRoot, { recursive: true });
  fs.symlinkSync(release, selector, "dir");
  const manifestPath = path.join(nextDir, PRERENDER_MANIFEST);
  const previewPropsPath = path.join(nextDir, PREVIEW_PROPS);
  fs.mkdirSync(path.dirname(previewPropsPath), { recursive: true });
  fs.writeFileSync(manifestPath, JSON.stringify({
    version: 4,
    routes: { "/": { initialRevalidateSeconds: false } },
    dynamicRoutes: {},
    preview: {
      previewModeId: "old-id",
      previewModeSigningKey: "old-signing",
      previewModeEncryptionKey: "old-encryption",
      preservedField: "keep-me",
    },
    notFoundRoutes: [],
  }, null, 2) + "\n");
  fs.writeFileSync(previewPropsPath, JSON.stringify({
    previewModeId: "old-id",
    previewModeSigningKey: "old-signing",
    previewModeEncryptionKey: "old-encryption",
    preservedField: "keep-me-too",
  }, null, 2) + "\n");
  return { root, installRoot, release, selector, nextDir, manifestPath, previewPropsPath };
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readManifest(manifestPath) {
  return readJson(manifestPath);
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.unref = () => {};
  return child;
}

test("rotates both preview files with one shared secret set and preserves other fields", (t) => {
  const fixture = createInstallFixture("rotate");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const beforeManifest = readManifest(fixture.manifestPath);
  const beforeProps = readJson(fixture.previewPropsPath);
  let generation = 0;

  rotatePreviewSecrets(fixture.nextDir, {
    randomBytes: (size) => Buffer.alloc(size, ++generation),
    randomUUID: () => "rotation-one",
  });
  const firstManifest = readManifest(fixture.manifestPath);
  const firstProps = readJson(fixture.previewPropsPath);
  rotatePreviewSecrets(fixture.nextDir, {
    randomBytes: (size) => Buffer.alloc(size, ++generation),
    randomUUID: () => "rotation-two",
  });
  const secondManifest = readManifest(fixture.manifestPath);
  const secondProps = readJson(fixture.previewPropsPath);

  assert.equal(firstManifest.preview.preservedField, beforeManifest.preview.preservedField);
  assert.equal(firstProps.preservedField, beforeProps.preservedField);
  assert.deepEqual(
    PREVIEW_SECRET_KEYS.map((key) => firstManifest.preview[key]),
    PREVIEW_SECRET_KEYS.map((key) => firstProps[key]),
  );
  assert.deepEqual(
    PREVIEW_SECRET_KEYS.map((key) => secondManifest.preview[key]),
    PREVIEW_SECRET_KEYS.map((key) => secondProps[key]),
  );
  for (const key of PREVIEW_SECRET_KEYS) {
    assert.notEqual(firstManifest.preview[key], beforeManifest.preview[key]);
    assert.notEqual(secondManifest.preview[key], firstManifest.preview[key]);
    assert.match(secondManifest.preview[key], /^[0-9a-f]{64}$/);
  }
  assert.equal(secondManifest.version, 4);
  assert.deepEqual(secondManifest.routes, { "/": { initialRevalidateSeconds: false } });
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.manifestPath)), ["prerender-manifest.json", "server"]);
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.previewPropsPath)), ["preview-props.json"]);
});

test("a failure replacing the second preview file rolls back the first", (t) => {
  const fixture = createInstallFixture("failure");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const beforeManifest = fs.readFileSync(fixture.manifestPath);
  const beforeProps = fs.readFileSync(fixture.previewPropsPath);
  const originalRename = fs.renameSync;
  fs.renameSync = ((from, to) => {
    if (path.resolve(String(to)) === path.resolve(fixture.previewPropsPath)) {
      const error = new Error("synthetic atomic replace failure");
      error.code = "EIO";
      throw error;
    }
    return originalRename(from, to);
  });
  try {
    assert.throws(
      () => rotatePreviewSecrets(fixture.nextDir, {
        randomBytes: (size) => Buffer.alloc(size, 7),
        randomUUID: () => "failed-rotation",
      }),
      /synthetic atomic replace failure/,
    );
  } finally {
    fs.renameSync = originalRename;
  }
  assert.deepEqual(fs.readFileSync(fixture.manifestPath), beforeManifest);
  assert.deepEqual(fs.readFileSync(fixture.previewPropsPath), beforeProps);
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.manifestPath)), ["prerender-manifest.json", "server"]);
  assert.deepEqual(fs.readdirSync(path.dirname(fixture.previewPropsPath)), ["preview-props.json"]);
});

test("startup rotates the synthetic production install before the substituted spawn", (t) => {
  const fixture = createInstallFixture("startup");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  let spawnCount = 0;
  const result = startPiWeb({
    args: ["--no-open", "--port", "30142"],
    env: {
      ...process.env,
      PI_WEB_INSTALL_DIR: fixture.installRoot,
      PI_WEB_30142_SELECTOR: fixture.selector,
    },
    packageDir: fixture.release,
    nextBin: "/synthetic/next/dist/bin/next",
    spawnImpl: () => {
      spawnCount += 1;
      return fakeChild();
    },
    wireLifecycle: () => {},
  });

  assert.equal(result.started, true);
  assert.equal(spawnCount, 1);
  assert.notEqual(readManifest(fixture.manifestPath).preview.previewModeId, "old-id");
  assert.notEqual(readJson(fixture.previewPropsPath).previewModeId, "old-id");
  assert.equal(
    readManifest(fixture.manifestPath).preview.previewModeId,
    readJson(fixture.previewPropsPath).previewModeId,
  );
});

test("missing or unwritable preview files fail closed before any spawn", (t) => {
  const fixture = createInstallFixture("write-gate");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PI_WEB_INSTALL_DIR: fixture.installRoot,
    PI_WEB_30142_SELECTOR: fixture.selector,
  };
  const originalManifest = fs.readFileSync(fixture.manifestPath);
  const originalProps = fs.readFileSync(fixture.previewPropsPath);
  let spawnCount = 0;
  const start = () => startPiWeb({
    args: ["--no-open", "--port", "30142"],
    env,
    packageDir: fixture.release,
    nextBin: "/synthetic/next/dist/bin/next",
    spawnImpl: () => { spawnCount += 1; return fakeChild(); },
    wireLifecycle: () => {},
  });

  fs.unlinkSync(fixture.manifestPath);
  assert.equal(start().started, false);
  assert.equal(spawnCount, 0);
  fs.writeFileSync(fixture.manifestPath, originalManifest);

  fs.unlinkSync(fixture.previewPropsPath);
  assert.equal(start().started, false);
  assert.equal(spawnCount, 0);
  fs.writeFileSync(fixture.previewPropsPath, originalProps);

  for (const failedFile of [".prerender-manifest.json-", ".preview-props.json-"]) {
    const originalOpen = fs.openSync;
    fs.openSync = ((filePath, ...args) => {
      if (String(filePath).includes(failedFile)) {
        const error = new Error("synthetic permission failure");
        error.code = "EACCES";
        throw error;
      }
      return originalOpen(filePath, ...args);
    });
    try {
      assert.equal(start().started, false);
    } finally {
      fs.openSync = originalOpen;
    }
    assert.equal(spawnCount, 0);
    assert.deepEqual(fs.readFileSync(fixture.manifestPath), originalManifest);
    assert.deepEqual(fs.readFileSync(fixture.previewPropsPath), originalProps);
  }
});

test("symlinked preview files fail the identity check before any spawn", (t) => {
  const fixture = createInstallFixture("identity-gate");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PI_WEB_INSTALL_DIR: fixture.installRoot,
    PI_WEB_30142_SELECTOR: fixture.selector,
  };
  let spawnCount = 0;
  const originalFiles = [
    [fixture.manifestPath, fs.readFileSync(fixture.manifestPath)],
    [fixture.previewPropsPath, fs.readFileSync(fixture.previewPropsPath)],
  ];

  for (const [filePath, contents] of originalFiles) {
    const outsidePath = `${filePath}.outside`;
    fs.writeFileSync(outsidePath, contents);
    fs.unlinkSync(filePath);
    fs.symlinkSync(outsidePath, filePath);
    const result = startPiWeb({
      args: ["--no-open", "--port", "30142"],
      env,
      packageDir: fixture.release,
      nextBin: "/synthetic/next/dist/bin/next",
      spawnImpl: () => {
        spawnCount += 1;
        return fakeChild();
      },
      wireLifecycle: () => {},
    });
    assert.equal(result.started, false);
    assert.equal(spawnCount, 0);
    assert.doesNotMatch(result.error, /old-id|old-signing|old-encryption/);
    fs.unlinkSync(filePath);
    fs.writeFileSync(filePath, contents);
    fs.unlinkSync(outsidePath);
  }
});

test("npm start scripts use the same fail-closed rotation command before Next", () => {
  const packageJson = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const script of [packageJson.scripts.start, packageJson.scripts["start:lan"]]) {
    assert.match(script, /^node bin\/rotate-preview-secrets\.js && next start /);
  }
});

test("browser URLs use a reachable local address without changing listener bindings", (t) => {
  const fixture = createInstallFixture("browser-url");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  for (const [hostname, browserHost] of [
    ["0.0.0.0", "127.0.0.1"], ["::", "[::1]"], ["[::]", "[::1]"],
    ["::1", "[::1]"], ["127.0.0.1", "127.0.0.1"], ["reader.example", "reader.example"],
  ]) {
    const calls = [], child = fakeChild();
    const result = startPiWeb({
      args: ["--port", "30141", "--hostname", hostname], env: {}, packageDir: fixture.release,
      nextBin: "/synthetic/next", rotateSecrets() {}, wireLifecycle() {},
      processImpl: { execPath: process.execPath, platform: "darwin", env: {}, stdout: { write() {} } },
      spawnImpl(command, args, options) { calls.push({ command, args, options }); return calls.length === 1 ? child : fakeChild(); },
    });
    assert.equal(result.started, true);
    child.stdout.emit("data", Buffer.from("Ready"));
    child.stdout.emit("data", Buffer.from("Ready again"));
    assert.equal(calls.length, 2, "one startup opens at most one browser tab");
    assert.equal(calls[0].args.at(-1), hostname);
    assert.equal(calls[0].options.env.PI_WEB_HOSTNAME, hostname);
    assert.equal(calls[1].command, "open");
    assert.deepEqual(calls[1].args, [`http://${browserHost}:30141`]);
  }
});

test("managed no-open startup never opens a browser after Ready", (t) => {
  const fixture = createInstallFixture("no-open");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  for (const options of [{ args: ["--no-open"], env: {} }, { args: [], env: { PI_WEB_NO_OPEN: "1" } }]) {
    const child = fakeChild(), calls = [];
    startPiWeb({
      ...options, packageDir: fixture.release, nextBin: "/synthetic/next", rotateSecrets() {}, wireLifecycle() {},
      processImpl: { execPath: process.execPath, platform: "darwin", env: {}, stdout: { write() {} } },
      spawnImpl(command, args) { calls.push({ command, args }); return child; },
    });
    child.stdout.emit("data", Buffer.from("Ready"));
    assert.equal(calls.length, 1);
  }
});

test("missing or damaged preview protection refuses startup without spawning", (t) => {
  const fixture = createInstallFixture("blocked");
  t.after(() => fs.rmSync(fixture.root, { recursive: true, force: true }));
  const malformed = JSON.stringify({ version: 4, routes: {}, dynamicRoutes: {} }) + "\n";
  const originals = new Map([
    [fixture.manifestPath, fs.readFileSync(fixture.manifestPath)],
    [fixture.previewPropsPath, fs.readFileSync(fixture.previewPropsPath)],
  ]);
  let spawnCount = 0;

  for (const damagedPath of [fixture.manifestPath, fixture.previewPropsPath]) {
    fs.writeFileSync(damagedPath, malformed);
    const result = startPiWeb({
      args: ["--no-open", "--port", "30142"],
      env: {
        ...process.env,
        PI_WEB_INSTALL_DIR: fixture.installRoot,
        PI_WEB_30142_SELECTOR: fixture.selector,
      },
      packageDir: fixture.release,
      nextBin: "/synthetic/next/dist/bin/next",
      spawnImpl: () => {
        spawnCount += 1;
        return fakeChild();
      },
      wireLifecycle: () => {},
    });

    assert.equal(result.started, false);
    assert.match(result.error, /refusing to start/);
    assert.equal(spawnCount, 0);
    assert.deepEqual(fs.readFileSync(damagedPath), Buffer.from(malformed));
    assert.doesNotMatch(result.error, /old-id|old-signing|old-encryption/);
    fs.writeFileSync(damagedPath, originals.get(damagedPath));
  }
});
