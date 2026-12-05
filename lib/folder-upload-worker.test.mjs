import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import uploadWorker from "../bin/folder-upload.cjs";
const folderUploadUnsupported = process.platform === "win32" ? "Folder upload requires macOS or Linux" : false;

function stagingFixture(t) {
  const parent = fs.mkdtempSync(join(tmpdir(), "reader-folder-staging-test-"));
  t.after(() => fs.rmSync(parent, { recursive: true }));
  const created = join(parent, "created");
  fs.mkdirSync(created);
  return { parent, created };
}

test("a newly created empty directory is cleaned if opening it fails", { skip: folderUploadUnsupported }, (t) => {
  const { parent, created } = stagingFixture(t);
  const failure = Object.assign(new Error("synthetic open failure"), { code: "EACCES" });
  const open = fs.openSync;
  const mocked = t.mock.method(fs, "openSync", (path, ...args) => {
    if (path === created) throw failure;
    return open(path, ...args);
  });
  assert.throws(() => uploadWorker.openCreatedDirectory(created), (error) => error === failure);
  assert.equal(mocked.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("failed staging verification does not clean a nonempty directory", { skip: folderUploadUnsupported }, (t) => {
  const { created } = stagingFixture(t);
  const retained = join(created, "keep.txt");
  fs.writeFileSync(retained, "keep");
  assert.throws(() => uploadWorker.openCreatedDirectory(created, () => false), /staging directory changed/);
  assert.equal(fs.readFileSync(retained, "utf8"), "keep");
});
