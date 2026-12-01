import assert from "node:assert/strict";
import test from "node:test";

const isWindows = process.platform === "win32";

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./paths.ts");
}

test("toNativePath converts git's POSIX output to native separators", async () => {
  const { toNativePath } = await loadSubject();
  if (isWindows) {
    // The regression this guards: `git rev-parse --path-format=absolute` prints
    // `D:/repo` on Windows, which never string-compares equal to a session cwd.
    assert.equal(toNativePath("D:/repo/sub"), "D:\\repo\\sub");
    assert.equal(toNativePath("D:\\repo\\sub"), "D:\\repo\\sub");
  } else {
    assert.equal(toNativePath("/repo/sub"), "/repo/sub");
  }
  assert.equal(toNativePath(""), "");
});

test("samePath ignores separator style on Windows and case differences on Windows and macOS", async () => {
  const { samePath } = await loadSubject();
  assert.equal(samePath("/a/b", "/a/b"), true);
  assert.equal(samePath("/a/b/", "/a/b"), true, "trailing separators must not matter");
  assert.equal(samePath("/a/./b", "/a/b"), true, "dot segments must not matter");
  assert.equal(samePath("/a/b", "/a/c"), false);
  assert.equal(samePath("", ""), true);
  assert.equal(samePath("", "/a"), false);

  assert.equal(samePath("D:/repo", "D:\\repo", "win32"), true, "separator style must not matter");
  assert.equal(samePath("d:\\repo", "D:\\repo", "win32"), true, "drive-letter case must not matter");
  assert.equal(samePath("D:\\Repo\\Sub", "d:/repo/sub", "win32"), true);
  assert.equal(samePath("D:\\repo\\", "D:/repo", "win32"), true);
  assert.equal(samePath("D:\\repo", "D:\\repo2", "win32"), false);

  assert.equal(samePath("/Users/zibuYu/Repo", "/Users/zibuyu/repo", "darwin"), true);
  assert.equal(samePath("/a\\b", "/a/b", "darwin"), false);

  // Linux is case-sensitive and backslash is a legal filename character.
  assert.equal(samePath("/Repo", "/repo", "linux"), false);
  assert.equal(samePath("/a\\b", "/a/b", "linux"), false);
});

test("toSlashPath normalizes to forward slashes", async () => {
  const { toSlashPath } = await loadSubject();
  assert.equal(toSlashPath("D:\\repo\\sub"), "D:/repo/sub");
  assert.equal(toSlashPath("/repo/sub"), "/repo/sub");
});

test("isWindowsAbsolutePath recognizes drive and UNC paths", async () => {
  const { isWindowsAbsolutePath } = await loadSubject();
  assert.equal(isWindowsAbsolutePath("D:\\repo"), true);
  assert.equal(isWindowsAbsolutePath("d:/repo"), true);
  assert.equal(isWindowsAbsolutePath("\\\\server\\share"), true);
  assert.equal(isWindowsAbsolutePath("relative/path"), false);
});

test("filePathFromApiSegments expands home-relative paths", async () => {
  const { filePathFromApiSegments } = await loadSubject();
  assert.equal(filePathFromApiSegments(["~"]), process.env.HOME || process.env.USERPROFILE);
  assert.equal(
    filePathFromApiSegments(["~", ".pi", "agent", "settings.json"]),
    `${process.env.HOME || process.env.USERPROFILE}/.pi/agent/settings.json`,
  );
});

test("filePathFromApiSegments restores Windows drive roots", async () => {
  const { filePathFromApiSegments } = await loadSubject();
  assert.equal(filePathFromApiSegments(["D:"]), "D:/");
  assert.equal(filePathFromApiSegments(["d:"]), "d:/");
  assert.equal(filePathFromApiSegments(["D:", "repo"]), "D:/repo");
  assert.equal(filePathFromApiSegments(["tmp", "repo"]), "/tmp/repo");
});

test("filePathFromApiSegments restores UNC roots", async () => {
  const { filePathFromApiSegments } = await loadSubject();
  // Clients encode the UNC root inside the first segment because a literal
  // "//" is normalized away by URL routing.
  assert.equal(
    filePathFromApiSegments(["//192.0.2.1", "share", "dir"]),
    "//192.0.2.1/share/dir",
  );
  // Bare segments remain root-relative paths on every platform.
  assert.equal(
    filePathFromApiSegments(["192.0.2.1", "share", "dir"]),
    "/192.0.2.1/share/dir",
  );
});
