import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, moduleCache: false });
const { isExistingDirectory } = await jiti.import("./file-access.ts");
const { admitExplicitPathProbe, hasParentDirectorySegment, isExistingPathWithinRoots } = await jiti.import("./path-security.ts");

test("checks directory existence without a permission list", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "reader-directory-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "project"));
  fs.writeFileSync(path.join(root, "file"), "fixture");
  assert.equal(isExistingDirectory(path.join(root, "project")), true);
  assert.equal(isExistingDirectory(path.join(root, "file")), false);
  assert.equal(isExistingDirectory(path.join(root, "missing")), false);
});

test("explicit project scope comparisons still resolve links and reject parent segments", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reader-scope-check-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const outside = path.join(root, "outside");
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(project, "link"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(isExistingPathWithinRoots(path.join(project, "link"), new Set([project])), false);
  assert.equal(hasParentDirectorySegment("/a/b/../c"), true);
  assert.equal(hasParentDirectorySegment("/a/..b/c.."), false);
});

test("safe explicit-path admission probes stay inside the admitted directory", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "reader-explicit-path-probe-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  const nested = path.join(project, "nested");
  const outside = path.join(root, "outside");
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, "file.txt"), "fixture");
  fs.symlinkSync(outside, path.join(project, "link"), process.platform === "win32" ? "junction" : "dir");
  const roots = new Set([project]);

  assert.deepEqual(admitExplicitPathProbe(project, nested, roots), { allowed: true, target: nested });
  assert.equal(admitExplicitPathProbe(project, path.join(project, "file.txt"), roots).reason, "target-not-directory");
  assert.equal(admitExplicitPathProbe(project, path.join(project, "link"), roots).reason, "target-outside-allow-list");
  assert.equal(admitExplicitPathProbe(project, `${project}${path.sep}..${path.sep}outside`, roots).reason, "parent-segment");
  assert.equal(admitExplicitPathProbe(project, outside, roots).reason, "target-outside-allow-list");
  assert.equal(admitExplicitPathProbe("relative", nested, roots).reason, "cwd-not-absolute");
  assert.equal(admitExplicitPathProbe(project, `${nested}${"x".repeat(501)}`, roots).reason, "target-too-long");
});
