import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import nodeTest from "node:test";
import { fileURLToPath } from "node:url";

const test = ["darwin", "linux"].includes(process.platform) ? nodeTest : (name, fn) => nodeTest(name, { skip: "repo-ops close fixture requires POSIX /usr/bin/git and process semantics" }, fn);
const source = fileURLToPath(new URL("../../.repo-ops", import.meta.url));
const gitExecutable = "/usr/bin/git";

function fixture(t) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "ro-")));
  const repo = join(scratch, "repo");
  const home = join(scratch, "home");
  const target = join(repo, ".worktrees", "task");
  const branch = "task/fixture";
  const children = [];
  const cleanup = [];
  mkdirSync(repo); mkdirSync(home);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin", HOME: home, LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = (...args) => {
    const result = spawnSync(gitExecutable, ["-C", repo, ...args], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  cpSync(source, join(repo, ".repo-ops"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), "/.worktrees/\n/.aoci/\n");
  writeFileSync(join(repo, "repo-ops.json"), JSON.stringify({
    schemaVersion: 2, mainBranch: "main", governance: { mode: "none" },
    delivery: { mode: "builtin", checks: [["secret-scan"]], pushPolicy: "confirm" },
  }) + "\n");
  git("add", ".gitignore", ".repo-ops", "repo-ops.json"); git("commit", "-qm", "fixture");
  const base = git("rev-parse", "HEAD"), remote = join(scratch, "remote.git");
  const initRemote = spawnSync(gitExecutable, ["init", "--bare", "-q", "-b", "main", remote], { env, encoding: "utf8" });
  assert.equal(initRemote.status, 0, initRemote.stderr);
  git("remote", "add", "origin", remote); git("push", "-q", "origin", "HEAD:refs/heads/main");
  const control = join(repo, ".git", "repo-ops", "control");
  for (const dir of [join(repo, ".git", "repo-ops"), control, join(control, "snapshots"), join(control, "tasks")]) mkdirSync(dir, { mode: 0o700 });
  const digest = createHash("sha256").update(readFileSync(join(source, "MANIFEST.sha256"))).digest("hex");
  const snapshot = join(control, "snapshots", digest);
  cpSync(source, snapshot, { recursive: true }); chmodSync(snapshot, 0o700);
  writeFileSync(join(control, "active.json"), JSON.stringify({ version: 1, manifestSha256: digest }), { mode: 0o600 });
  git("worktree", "add", "-qb", branch, target, base);
  writeFileSync(join(target, "candidate.txt"), "fixture candidate\n");
  git("-C", target, "add", "candidate.txt"); git("-C", target, "commit", "-qm", "candidate");
  const sha = git("-C", target, "rev-parse", "HEAD");
  const landed = spawnSync("python3", ["-B", join(snapshot, "deliver"), "--repo", target, "land", "--confirm"], { cwd: target, env, encoding: "utf8", timeout: 90000 });
  assert.equal(landed.status, 0, landed.stdout + landed.stderr);
  git("merge", "--ff-only", sha);
  const close = (args = [], extraEnv = {}) => spawnSync("python3", ["-B", join(repo, ".repo-ops", "deliver"), "close", "--worktree", target, "--branch", branch, "--sha", sha, ...args], {
    cwd: repo, env: { ...env, ...extraEnv }, encoding: "utf8", timeout: 90000,
  });
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await once(child, "exit");
      }
    }
    for (const closeResource of cleanup.reverse()) await closeResource();
    if (existsSync(target)) git("worktree", "remove", "--force", "--", target);
    rmSync(scratch, { recursive: true, force: true });
    assert.equal(existsSync(scratch), false);
  });
  return { scratch, repo, home, target, branch, sha, env, git, close, children, cleanup, snapshot };
}

function mustReject(result, target) {
  assert.notEqual(result.status, 0, result.stdout);
  assert.equal(existsSync(target), true, "a rejected close must preserve the worktree");
}

function assertClosed(f, result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "closed");
  assert.equal(existsSync(f.target), false);
  assert.equal(f.git("branch", "--list", f.branch), "");
  assert.doesNotMatch(f.git("worktree", "list", "--porcelain"), /worktree .*\.worktrees\/task/);
}

function executable(path, content) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}

test("close requires explicit review and removes only the merged task", (t) => {
  const f = fixture(t);
  mustReject(f.close(), f.target);
  mustReject(f.close(["--attest-reviewed", "--sha", "0".repeat(40)]), f.target);
  mustReject(f.close(["--attest-reviewed", "--branch", "task/wrong"]), f.target);
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("close preserves an occupied worktree until its own process exits", async (t) => {
  const f = fixture(t);
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setInterval(() => {}, 1000)"], {
    cwd: f.target, env: f.env, stdio: ["ignore", "pipe", "pipe"],
  });
  f.children.push(child);
  await once(child.stdout, "data");
  const rejected = f.close(["--attest-reviewed"]);
  mustReject(rejected, f.target);
  assert.match(rejected.stderr, /进程占用/);
  assert.equal(child.exitCode, null, "close must not stop the process");
  child.kill("SIGTERM");
  await once(child, "exit");
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("ignored AOCI material and unclassified empty directories block close", (t) => {
  const f = fixture(t);
  const aoci = join(f.target, ".aoci");
  mkdirSync(aoci);
  writeFileSync(join(aoci, "ledger.jsonl"), "fixture evidence\n");
  const ignored = f.close(["--attest-reviewed"]);
  mustReject(ignored, f.target);
  assert.match(ignored.stderr, /忽略对象/);
  rmSync(join(aoci, "ledger.jsonl"));
  const empty = f.close(["--attest-reviewed"]);
  mustReject(empty, f.target);
  assert.match(empty.stderr, /空目录/);
  rmSync(aoci, { recursive: true });
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("hidden index flags and ignored file-mode changes cannot hide WIP", (t) => {
  const f = fixture(t);
  const tracked = join(f.target, "repo-ops.json");
  const original = readFileSync(tracked);
  for (const [flag, undo] of [["--assume-unchanged", "--no-assume-unchanged"], ["--skip-worktree", "--no-skip-worktree"]]) {
    f.git("-C", f.target, "update-index", flag, "repo-ops.json");
    writeFileSync(tracked, Buffer.concat([original, Buffer.from(" ")]));
    const result = f.close(["--attest-reviewed"]);
    mustReject(result, f.target);
    assert.match(result.stderr, /隐藏改动标记/);
    writeFileSync(tracked, original);
    f.git("-C", f.target, "update-index", undo, "repo-ops.json");
  }
  f.git("config", "core.filemode", "false");
  chmodSync(tracked, 0o755);
  const result = f.close(["--attest-reviewed"]);
  mustReject(result, f.target);
  assert.match(result.stderr, /文件模式变化/);
  chmodSync(tracked, 0o644);
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("failed or unavailable process inspection cannot authorize removal", (t) => {
  const f = fixture(t);
  const bin = join(f.scratch, "failed-probe-bin");
  mkdirSync(bin);
  executable(join(bin, "lsof"), "#!/bin/sh\necho 'fixture probe failure' >&2\nexit 1\n");
  const rejected = f.close(["--attest-reviewed"], { PATH: `${bin}:${f.env.PATH}` });
  mustReject(rejected, f.target);
  assert.match(rejected.stderr, /句柄检查/);
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("a reviewed shared SSH cwd is exempt only for its exact process identity", async (t) => {
  const f = fixture(t);
  const socket = join(f.scratch, "s");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  f.cleanup.push(async () => { if (server.listening) await new Promise((resolve) => server.close(resolve)); });
  const bin = join(f.scratch, "shared-ssh-bin");
  mkdirSync(bin);
  executable(join(bin, "lsof"), "#!/bin/sh\nprintf 'p424242\\0c%s\\0\\nfcwd\\0n%s\\0\\n' \"$FIXTURE_COMMAND\" \"$FIXTURE_WORKTREE\"\n");
  executable(join(bin, "ps"), "#!/bin/sh\ncase \"$4\" in\nuid=) printf '%s\\n' \"$FIXTURE_UID\";;\nlstart=) printf '%s\\n' \"$FIXTURE_START\";;\n*) exit 1;;\nesac\n");
  executable(join(bin, "ssh"), "#!/bin/sh\nprintf 'Master running (pid=424242)\\n' >&2\n");
  const start = "Thu Dec 17 15:57:22 2026";
  const env = { PATH: `${bin}:${f.env.PATH}`, FIXTURE_WORKTREE: f.target, FIXTURE_COMMAND: "ssh", FIXTURE_UID: String(process.getuid()), FIXTURE_START: start, FIXTURE_SOCKET: socket };
  mustReject(f.close(["--attest-reviewed"], env), f.target);
  mustReject(f.close(["--attest-reviewed", "--shared-ssh", `424242=${start}=${socket}`], { ...env, FIXTURE_COMMAND: "sleep" }), f.target);
  mustReject(f.close(["--attest-reviewed", "--shared-ssh", `424242=Thu Dec 17 15:57:23 2026=${socket}`], env), f.target);
  assertClosed(f, f.close(["--attest-reviewed", "--shared-ssh", `424242=${start}=${socket}`], env));
  assert.equal(server.listening, true, "close must leave the shared socket owner running");
});

test("a shared SSH process identity change between probes preserves the task", async (t) => {
  const f = fixture(t);
  const socket = join(f.scratch, "s2");
  const server = createServer();
  server.listen(socket);
  await once(server, "listening");
  f.cleanup.push(async () => { if (server.listening) await new Promise((resolve) => server.close(resolve)); });
  const bin = join(f.scratch, "changing-ssh-bin");
  mkdirSync(bin);
  executable(join(bin, "lsof"), "#!/bin/sh\nprintf 'p424242\\0cssh\\0\\nfcwd\\0n%s\\0\\n' \"$FIXTURE_WORKTREE\"\n");
  executable(join(bin, "ps"), "#!/bin/sh\ncase \"$4\" in\nuid=) printf '%s\\n' \"$FIXTURE_UID\";;\nlstart=) n=0; [ ! -e \"$HOME/ssh-count\" ] || read -r n < \"$HOME/ssh-count\"; n=$((n+1)); printf '%s\\n' \"$n\" > \"$HOME/ssh-count\"; if [ \"$n\" -gt 2 ]; then printf 'Thu Dec 17 15:57:23 2026\\n'; else printf '%s\\n' \"$FIXTURE_START\"; fi;;\n*) exit 1;;\nesac\n");
  executable(join(bin, "ssh"), "#!/bin/sh\nprintf 'Master running (pid=424242)\\n' >&2\n");
  const start = "Thu Dec 17 15:57:22 2026";
  const env = { PATH: `${bin}:${f.env.PATH}`, FIXTURE_WORKTREE: f.target, FIXTURE_UID: String(process.getuid()), FIXTURE_START: start, FIXTURE_SOCKET: socket };
  const result = f.close(["--attest-reviewed", "--shared-ssh", `424242=${start}=${socket}`], env);
  mustReject(result, f.target);
  assert.match(result.stderr, /身份或启动时间不符/);
  assert.equal(server.listening, true);
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("a newly appeared handle between probes preserves the task and can be retried", (t) => {
  const f = fixture(t);
  const bin = join(f.scratch, "changed-probe-bin");
  mkdirSync(bin);
  executable(join(bin, "lsof"), "#!/bin/sh\nif [ ! -e \"$HOME/probe-seen\" ]; then : > \"$HOME/probe-seen\"; exit 1; fi\nprintf 'p424243\\0cnode\\0\\nfcwd\\0n%s\\0\\n' \"$FIXTURE_WORKTREE\"\n");
  const result = f.close(["--attest-reviewed"], { PATH: `${bin}:${f.env.PATH}`, FIXTURE_WORKTREE: f.target });
  mustReject(result, f.target);
  assert.match(result.stderr, /进程占用/);
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("a failed branch deletion resumes from the durable exact close intent", (t) => {
  const f = fixture(t);
  const bin = join(f.scratch, "branch-failure-bin");
  mkdirSync(bin);
  executable(join(bin, "git"), `#!/bin/sh\nif [ "$3" = branch ] && [ "$4" = -d ]; then exit 1; fi\nexec ${gitExecutable} "$@"\n`);
  const result = f.close(["--attest-reviewed"], { PATH: `${bin}:${f.env.PATH}` });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /分支删除失败/);
  assert.equal(existsSync(f.target), false);
  assert.equal(f.git("branch", "--list", f.branch), `  ${f.branch}`.trim());
  assertClosed(f, f.close(["--attest-reviewed"]));
});

test("a clean uninitialized gitlink does not prevent close", (t) => {
  const f = fixture(t);
  f.git("-C", f.target, "update-index", "--add", "--cacheinfo", "160000", f.sha, "module");
  f.git("-C", f.target, "commit", "-qm", "uninitialized gitlink");
  const merged = f.git("-C", f.target, "rev-parse", "HEAD");
  mkdirSync(join(f.target, "module"));
  const landed = spawnSync("python3", ["-B", join(f.snapshot, "deliver"), "--repo", f.target, "land", "--confirm"], { cwd: f.target, env: f.env, encoding: "utf8", timeout: 90000 });
  assert.equal(landed.status, 0, landed.stdout + landed.stderr);
  f.git("merge", "--ff-only", merged);
  assertClosed(f, f.close(["--attest-reviewed", "--sha", merged]));
});

test("dirty and unmerged task candidates cannot be closed", (t) => {
  const f = fixture(t);
  writeFileSync(join(f.target, "wip.txt"), "untracked fixture work\n");
  mustReject(f.close(["--attest-reviewed"]), f.target);
  f.git("-C", f.target, "add", "wip.txt");
  f.git("-C", f.target, "commit", "-qm", "unmerged fixture");
  const unmerged = f.git("-C", f.target, "rev-parse", "HEAD");
  const result = f.close(["--attest-reviewed", "--sha", unmerged]);
  mustReject(result, f.target);
  assert.match(result.stderr, /尚未合入/);
});

test("a symlinked worktree path is rejected", (t) => {
  const f = fixture(t);
  const alias = join(dirname(f.target), "alias");
  symlinkSync(f.target, alias);
  const result = f.close(["--attest-reviewed", "--worktree", alias]);
  mustReject(result, f.target);
  assert.match(result.stderr, /符号链接/);
  rmSync(alias);
  assertClosed(f, f.close(["--attest-reviewed"]));
});
