import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { collectWorktreeDirtySummaries, inspectWorktreeNode, parsePorcelainStatusZ, summarizePorcelainStatus } = await jiti.import("./worktree.ts");

function git(repository, args) {
  return execFileSync("git", ["-C", repository, ...args], { encoding: "utf8" });
}

function createFixtureRepository() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-worktree-status-")));
  git(root, ["init", "--quiet"]);
  fs.writeFileSync(path.join(root, "tracked.txt"), "tracked\n");
  git(root, ["add", "tracked.txt"]);
  git(root, ["-c", "user.name=Reader Test", "-c", "user.email=reader@example.invalid", "commit", "--quiet", "-m", "fixture"]);
  return root;
}

test("porcelain -z status keeps leading columns and rename records together", () => {
  const output = [
    " M credentials.env",
    "?? notes.txt",
    "!! ignored.log",
    "R  renamed.txt",
    "credentials.json",
    "",
  ].join("\0");
  const entries = parsePorcelainStatusZ(output);
  assert.deepEqual(entries.map((entry) => entry.status), [" M", "??", "!!", "R "]);
  assert.deepEqual(entries[3]?.paths, ["renamed.txt", "credentials.json"]);

  assert.deepEqual(summarizePorcelainStatus(output), {
    state: "dirty",
    hasUncommitted: true,
    dirtyCount: 3,
    stagedCount: 1,
    unstagedCount: 1,
    untrackedCount: 1,
    ignoredCount: 1,
    latestUncommittedMtimeMs: null,
  });
});

test("empty porcelain status is a clean summary", () => {
  assert.deepEqual(summarizePorcelainStatus(""), {
    state: "clean",
    hasUncommitted: false,
    dirtyCount: 0,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    ignoredCount: 0,
    latestUncommittedMtimeMs: null,
  });
});

test("paginates current HEAD inspection history", async (t) => {
  const root = createFixtureRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const subject of ["commit-1", "commit-2", "commit-3"]) {
    fs.writeFileSync(path.join(root, `${subject}.txt`), `${subject}\n`);
    git(root, ["add", "."]);
    git(root, ["-c", "user.name=Reader Test", "-c", "user.email=reader@example.invalid", "commit", "--quiet", "-m", subject]);
  }

  const firstPage = await inspectWorktreeNode(root, root, { commitLimit: 2, commitSkip: 0 });
  assert.deepEqual(firstPage.commits.map((commit) => commit.subject), ["commit-3", "commit-2"]);
  assert.equal(firstPage.hasMoreCommits, true);

  const secondPage = await inspectWorktreeNode(root, root, { commitLimit: 2, commitSkip: 2 });
  assert.deepEqual(secondPage.commits.map((commit) => commit.subject), ["commit-1", "fixture"]);
  assert.equal(secondPage.hasMoreCommits, false);
});

test("sorts uncommitted files newest first and exposes the latest mtime", async (t) => {
  const root = createFixtureRepository();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const olderPath = path.join(root, "older.txt");
  const newerPath = path.join(root, "newer.txt");
  fs.writeFileSync(olderPath, "older\n");
  fs.writeFileSync(newerPath, "newer\n");
  const olderMtimeMs = Date.now() - 20_000;
  const newerMtimeMs = Date.now() - 5_000;
  fs.utimesSync(olderPath, new Date(olderMtimeMs), new Date(olderMtimeMs));
  fs.utimesSync(newerPath, new Date(newerMtimeMs), new Date(newerMtimeMs));

  const [summaryMap, inspection] = await Promise.all([
    collectWorktreeDirtySummaries([{ path: root }]),
    inspectWorktreeNode(root, root),
  ]);
  assert.equal(summaryMap.get(root)?.latestUncommittedMtimeMs, Math.round(newerMtimeMs));
  assert.deepEqual(inspection.dirtyFiles.map((file) => file.path), ["newer.txt", "older.txt"]);
});
