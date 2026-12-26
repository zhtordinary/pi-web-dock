import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

async function loadSubject() {
  return import("./git-status.ts");
}

test("parses null-delimited Git status entries including renames", async () => {
  const { parseGitPorcelainV1 } = await loadSubject();
  const entries = parseGitPorcelainV1([
    " M components/App.tsx",
    "?? notes.txt",
    "R  src/new-name.ts",
    "src/old-name.ts",
    "",
  ].join("\0"));

  assert.deepEqual(entries, [
    {
      path: "components/App.tsx",
      indexStatus: " ",
      worktreeStatus: "M",
    },
    {
      path: "notes.txt",
      indexStatus: "?",
      worktreeStatus: "?",
    },
    {
      path: "src/new-name.ts",
      originalPath: "src/old-name.ts",
      indexStatus: "R",
      worktreeStatus: " ",
    },
  ]);
});

test("classifies Git status for explorer badges", async () => {
  const { classifyGitStatus } = await loadSubject();
  const classify = (pair) => classifyGitStatus({
    path: "file.ts",
    indexStatus: pair[0],
    worktreeStatus: pair[1],
  });

  assert.deepEqual(classify(" M"), { status: "modified", code: "M" });
  assert.deepEqual(classify("??"), { status: "untracked", code: "U" });
  assert.deepEqual(classify("A "), { status: "added", code: "A" });
  assert.deepEqual(classify("R "), { status: "renamed", code: "R" });
  assert.deepEqual(classify("UU"), { status: "conflict", code: "C" });
  assert.deepEqual(classify(" D"), { status: "deleted", code: "D" });
});

async function loadGitChanges() {
  return createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("./git-changes.ts");
}

function git(repository, args) {
  return execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" });
}

function createFixtureRepository() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-git-diff-")));
  git(root, ["init", "--quiet"]);
  fs.writeFileSync(path.join(root, "tracked.txt"), "before\n");
  git(root, ["add", "tracked.txt"]);
  git(root, ["-c", "user.name=Reader Test", "-c", "user.email=reader@example.invalid", "commit", "--quiet", "-m", "fixture"]);
  return root;
}

test("counts staged new files before the first commit and keeps untracked files bounded", async (t) => {
  const { getGitStatus } = await loadGitChanges();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-git-unborn-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "--quiet"]);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "staged.ts"), "one\ntwo\nthree\n");
  git(root, ["add", "src/staged.ts"]);
  fs.writeFileSync(path.join(root, "untracked.txt"), "one\ntwo");

  const status = await getGitStatus(path.join(root, "src"));
  assert.equal(status.isGitRepository, true);
  assert.equal(status.additions, 3);
  assert.equal(status.deletions, 0);
  assert.ok(status.files.some((file) => path.relative(root, fs.realpathSync.native(file.filePath)) === path.join("src", "staged.ts")));
  // A non-unborn repository continues to use the normal tracked diff path.
  git(root, ["-c", "user.name=Reader Test", "-c", "user.email=reader@example.invalid", "commit", "--quiet", "-m", "fixture"]);
  const afterCommit = await getGitStatus(root);
  assert.equal(afterCommit.additions, 2);
});

test("reads and stages Git changes through a physical path alias", async (t) => {
  const { getGitFileDiff, getGitStatus } = await loadGitChanges();
  const { runGitWrite } = await createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false }).import("./git-write.ts");
  const root = fs.realpathSync.native(createFixtureRepository());
  const link = process.platform === "win32" ? null : path.join(root, ".git", "reader-path-alias");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  let alias;
  if (process.platform === "win32") {
    const cmd = path.join(process.env.SystemRoot, "System32", "cmd.exe");
    alias = execFileSync(cmd, ["/d", "/u", "/v:off", "/s", "/c", 'for %I in ("%READER_TEST_GIT_ROOT%") do @echo %~sI'], {
      encoding: "utf16le",
      windowsVerbatimArguments: true,
      env: { ...process.env, READER_TEST_GIT_ROOT: root },
    }).trim();
    if (path.relative(alias, root) === "") t.diagnostic("8.3 aliases unavailable; exercising the physical path");
  } else {
    fs.symlinkSync(root, link, "dir");
    alias = link;
  }
  assert.equal(path.relative(fs.realpathSync.native(alias), root), "");

  fs.writeFileSync(path.join(root, "tracked.txt"), "after\n");
  const status = await getGitStatus(alias);
  assert.equal(status.files.length, 1);
  assert.equal(status.files[0].status, "modified");
  assert.equal(status.divergenceKnown, true);
  const modified = await getGitFileDiff(alias, path.join(alias, "tracked.txt"));
  assert.equal(modified.supported, true);
  assert.match(modified.patch, /\+after/);
  await runGitWrite(alias, "stage", { paths: ["tracked.txt"] });
  assert.equal(git(root, ["diff", "--cached", "--name-only"]).trim(), "tracked.txt");

  fs.unlinkSync(path.join(root, "tracked.txt"));
  const deletedAlias = await getGitFileDiff(alias, path.join(alias, "tracked.txt"));
  if (link) {
    assert.deepEqual(deletedAlias, { supported: false });
  } else {
    assert.equal(deletedAlias.supported, true);
    assert.equal(deletedAlias.status, "deleted");
  }
  const deleted = await getGitFileDiff(root, path.join(root, "tracked.txt"));
  assert.equal(deleted.supported, true);
  assert.equal(deleted.status, "deleted");
});

test("authorizes physical Git targets and keeps deleted files diffable", async (t) => {
  const { getGitFileDiff } = await loadGitChanges();
  const root = createFixtureRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  fs.writeFileSync(path.join(root, "tracked.txt"), "after\n");
  const modified = await getGitFileDiff(root, path.join(root, "tracked.txt"));
  assert.equal(modified.supported, true);
  assert.equal(modified.status, "modified");
  assert.match(modified.patch, /-before/);
  assert.match(modified.patch, /\+after/);

  fs.unlinkSync(path.join(root, "tracked.txt"));
  const deleted = await getGitFileDiff(root, path.join(root, "tracked.txt"));
  assert.equal(deleted.supported, true);
  assert.equal(deleted.status, "deleted");
  assert.match(deleted.patch, /-before/);
});

test("bounded Git patches support large tracked files and renames without accepting large new or binary files", async (t) => {
  const { getGitFileDiff } = await loadGitChanges();
  const root = createFixtureRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const large = "unchanged line content\n".repeat(500_000) + "original end\n";
  const file = path.join(root, "large.txt");
  const binary = path.join(root, "binary.dat");
  fs.writeFileSync(file, large);
  assert.ok(fs.statSync(file).size > 10 * 1024 * 1024);
  fs.writeFileSync(binary, Buffer.alloc(300_000));
  git(root, ["add", "large.txt", "binary.dat"]);
  git(root, ["-c", "user.name=Reader Test", "-c", "user.email=reader@example.invalid", "commit", "--quiet", "-m", "large fixtures"]);

  fs.writeFileSync(file, large.replace("original end", "changed end"));
  const modified = await getGitFileDiff(root, file);
  assert.equal(modified.supported, true);
  assert.match(modified.patch, /\+changed end/);
  const renamed = path.join(root, "renamed.txt");
  git(root, ["mv", "large.txt", "renamed.txt"]);
  git(root, ["add", "renamed.txt"]);
  const moved = await getGitFileDiff(root, renamed);
  assert.equal(moved.supported, true);
  assert.match(moved.patch, /\+changed end/);

  fs.writeFileSync(binary, Buffer.concat([Buffer.alloc(300_000), Buffer.from([1])]));
  assert.deepEqual(await getGitFileDiff(root, binary), { supported: false });
  const newLarge = path.join(root, "new-large.txt");
  fs.writeFileSync(newLarge, large);
  assert.equal((await getGitFileDiff(root, newLarge)).supported, false);
  const newSmall = path.join(root, "new-small.txt");
  fs.writeFileSync(newSmall, "new content\n");
  assert.equal((await getGitFileDiff(root, newSmall)).supported, true);

});

test("rejects non-repository, unrecognized missing, and physical escape targets", async (t) => {
  const { getGitFileDiff } = await loadGitChanges();
  const root = createFixtureRepository();
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-git-outside-")));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(outside, "secret.txt"), "secret\n");
  fs.symlinkSync(outside, path.join(root, "outside-dir"), "dir");
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "outside-file"));

  assert.deepEqual(
    await getGitFileDiff(root, path.join(root, "missing.txt")),
    { supported: false },
  );
  assert.deepEqual(
    await getGitFileDiff(outside, path.join(outside, "secret.txt")),
    { supported: false },
  );
  assert.deepEqual(
    await getGitFileDiff(root, path.join(root, "outside-dir", "secret.txt")),
    { supported: false },
  );
  assert.deepEqual(
    await getGitFileDiff(root, path.join(root, "outside-file")),
    { supported: false },
  );
});
