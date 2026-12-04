import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { NextRequest } from "next/server.js";

const source = await readFile(new URL("./[...path]/route.ts", import.meta.url), "utf8");

test("file rename route permits links while protecting path segments and collisions", () => {
  assert.match(source, /export async function PATCH\(/);
  assert.match(source, /parseFileRenameBody/);
  assert.match(source, /validateUploadFileNames\(\[parsed\.name\]\)/);
  assert.match(source, /hasParentDirectorySegment\(filePath\)/);
  assert.match(source, /!stat\.isSymbolicLink\(\)/);
  assert.doesNotMatch(source, /The project root cannot be renamed|Symbolic links cannot be renamed/);
  assert.match(source, /A file or folder with that name already exists/);
  assert.match(source, /renamePathNoClobberSync\(filePath, targetPath\)/);
  assert.doesNotMatch(source, /fs\.renameSync\(filePath, targetPath\)/);
  assert.doesNotMatch(source, /execFileSync\("mv", \["-n", sourcePath, targetPath\]/);
});

test("session-name route resolves transient RPC before disk lookup", async () => {
  const sessionRoute = await readFile(new URL("../sessions/[id]/route.ts", import.meta.url), "utf8");
  assert.match(sessionRoute, /const live = getRpcSession\(id\);[\s\S]*?if \(live\?\.isAlive\(\)\)/);
  assert.match(sessionRoute, /if \(live\?\.isAlive\(\)\)[\s\S]*?await live\.send\(\{ type: "set_session_name"/);
});

test("file rename route keeps remote proxy compatibility through PATCH", () => {
  assert.match(source, /const MAX_RENAME_REQUEST_BYTES = 16 \* 1024/);
  assert.match(source, /readJsonWithinLimit\(request, MAX_RENAME_REQUEST_BYTES\)/);
  assert.match(source, /Rename request is too large/);
  assert.match(source, /status: 413/);
  assert.match(source, /samePath\(filePath, targetPath\)/);
});

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { PATCH } = await jiti.import("./[...path]/route.ts");
const { encodeFilePathForApi } = await jiti.import("../../../lib/file-paths.ts");

function renameInExplorer(filePath, name, signal) {
  const encoded = encodeFilePathForApi(filePath);
  return PATCH(new NextRequest(`http://localhost/api/files/${encoded}`, {
    method: "PATCH", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ name }), signal,
  }), { params: Promise.resolve({ path: encoded.split("/").map(decodeURIComponent) }) });
}

test("file explorer preserves main and linked Git checkouts and their parent folders", async t => {
  const root = await mkdtemp(join(tmpdir(), "reader-rename-worktree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, "main");
  const parent = join(root, "work-trees");
  const linked = join(parent, "linked");
  await mkdir(main);
  await mkdir(parent);
  const git = (...args) => execFileSync("git", ["-C", main, "-c", "core.hooksPath=/dev/null", ...args], {
    env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, encoding: "utf8",
  });
  git("init", "-q");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "fixture", "--allow-empty");
  git("worktree", "add", "--detach", "--quiet", linked);

  for (const [label, from] of [
    ["main", main], ["linked", linked], ["parent", parent], ["Git metadata directory", join(main, ".git")],
    ["Git metadata entry", join(main, ".git", "HEAD")],
  ]) {
    await t.test(label, async () => {
      const destination = join(from, "..", "new-name");
      const response = await renameInExplorer(from, "new-name");
      // Restore this synthetic entry if the other regression cases still need it.
      if (response.ok && (await response.json()).renamed) await rename(destination, from);
      assert.equal(response.status, 409);
      assert.ok(await lstat(from));
      await assert.rejects(lstat(destination), { code: "ENOENT" });
    });
  }
  assert.match(git("worktree", "list", "--porcelain"), /worktree .*linked/);
});

test("ordinary file, folder and link renames keep no-op and no-overwrite behavior", async t => {
  const root = await mkdtemp(join(tmpdir(), "reader-rename-ordinary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "old.txt");
  await writeFile(file, "source");
  await writeFile(join(root, "taken.txt"), "target");
  assert.equal((await (await renameInExplorer(file, "old.txt")).json()).renamed, false);
  assert.equal((await renameInExplorer(file, "taken.txt")).status, 409);
  assert.equal((await renameInExplorer(file, "fresh.txt")).status, 200);
  assert.equal(await readFile(join(root, "taken.txt"), "utf8"), "target");
  assert.equal(await readFile(join(root, "fresh.txt"), "utf8"), "source");

  const folder = join(root, "folder");
  await mkdir(folder);
  await writeFile(join(folder, "visible.txt"), "normal folder");
  assert.equal((await renameInExplorer(folder, "unused", AbortSignal.abort())).status, 409);
  assert.equal((await renameInExplorer(folder, "new-folder")).status, 200);
  assert.equal(await readFile(join(root, "new-folder", "visible.txt"), "utf8"), "normal folder");

  // Renaming a link must not descend into or move the checkout it points to.
  if (process.platform !== "win32") {
    const target = join(root, "checkout");
    await mkdir(join(target, ".git"), { recursive: true });
    const link = join(root, "original-link");
    await symlink(target, link);
    assert.equal((await renameInExplorer(link, "new-link")).status, 200);
    assert.equal((await lstat(join(root, "new-link"))).isSymbolicLink(), true);
    assert.equal((await lstat(join(target, ".git"))).isDirectory(), true);
  }
});
