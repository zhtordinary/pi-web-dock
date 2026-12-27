import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const workflows = fileURLToPath(new URL("../../.github/workflows/", import.meta.url));

function checkWindowsFullTestCommand(workflow) {
  const windowsPackage = workflow.jobs?.["package-windows"];
  assert.ok(windowsPackage, "Windows package job must exist");
  assert.equal(windowsPackage["continue-on-error"], undefined, "Windows packaging failures must fail CI");
  const testCommands = windowsPackage.steps.filter((step) => typeof step.run === "string" && step.run.startsWith("npm run test:all")).map((step) => step.run);
  assert.deepEqual(testCommands, ["npm run test:all -- --test-reporter=tap"], "Windows must run the complete suite with live TAP output");
  assert.doesNotMatch(testCommands[0], /--test-(?:name-pattern|only|skip-pattern|force-exit)(?:=|\b)/, "Windows test command must not skip tests or force exit");
}

function checkPullRequestWorkflow(workflow) {
  const events = typeof workflow.on === "string" ? [workflow.on]
    : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on ?? {});
  assert.ok(!events.includes("pull_request_target"), "untrusted PRs cannot use pull_request_target");
  assert.ok(!events.includes("workflow_run"), "workflow_run requires a separate trusted-artifact design");
  if (!events.includes("pull_request")) return false;

  assert.deepEqual(workflow.permissions, { contents: "read" }, "PR workflow permissions must be read-only");
  let checkouts = 0;
  for (const job of Object.values(workflow.jobs ?? {})) {
    assert.match(job["runs-on"], /^(ubuntu|macos|windows)-(latest|[0-9][0-9.]*)$/, "PR jobs must use a GitHub-hosted runner");
    assert.equal(job.permissions, undefined, "PR jobs cannot override workflow permissions");
    assert.equal(job.environment, undefined, "PR jobs cannot use a privileged deployment environment");
    assert.ok(!/\$\{\{[^}]*\bsecrets\b/i.test(JSON.stringify(job)), "PR jobs cannot receive secrets");
    assert.ok(Array.isArray(job.steps), "reusable jobs require a separate trust review");
    for (const step of job.steps) {
      const action = step.uses ?? "";
      if (action) assert.match(action, /^[^@\s]+@[0-9a-f]{40}$/, "PR actions must use immutable commits");
      if (action.startsWith("actions/checkout@")) {
        checkouts += 1;
        assert.equal(step.with?.["persist-credentials"], false, "checkout must not persist credentials");
        assert.ok(!Object.hasOwn(step.with ?? {}, "token"), "checkout must not receive an explicit token");
      }
      assert.ok(!action.startsWith("actions/cache"), "PR jobs cannot share dependency caches");
      if (action.startsWith("actions/setup-node@")) {
        assert.equal(step.with?.cache, undefined, "PR jobs cannot enable setup-node caching");
      }
    }
  }
  assert.ok(checkouts > 0, "PR workflow must contain an inspected checkout");
  return true;
}

test("every PR workflow uses hosted runners without persistent credentials or shared caches", () => {
  const files = readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name));
  assert.ok(files.length > 0, "no workflows found");
  const checked = files.filter((file) => checkPullRequestWorkflow(load(readFileSync(join(workflows, file), "utf8"))));
  assert.ok(checked.length > 0, "no PR workflow found");
  const ci = load(readFileSync(join(workflows, "ci.yml"), "utf8"));
  checkWindowsFullTestCommand(ci);
  const smoke = readFileSync(join(workflows, "../scripts/package-smoke.sh"), "utf8");
  for (const output of ["package tarball sha256:", "package tarball npm integrity:", "package tarball file count:"]) {
    assert.match(smoke, new RegExp(output), `package smoke must print ${output}`);
  }
  const packageJson = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts.prepack, "node scripts/prepare-npm-build.mjs");
  assert.ok(packageJson.files.includes("scripts/prepare-npm-build.mjs"));
  assert.ok(packageJson.files.includes("!.next/diagnostics"));
  assert.ok(packageJson.files.includes("!.next/trace"));
  assert.ok(packageJson.files.includes("!.next/trace-build"));
  assert.ok(packageJson.files.includes("!.next/types"));
});

test("package smoke reaps the installed launcher and its server before fixture cleanup", async (t) => {
  const source = readFileSync(join(workflows, "../scripts/package-smoke.sh"), "utf8");
  const runner = /node - "\$work" 30151 <<'NODE'\n([\s\S]+?)\nNODE/.exec(source)?.[1];
  assert.ok(runner, "the real smoke supervisor must run against the fixture");
  const root = mkdtempSync(join(tmpdir(), "reader-package-smoke-process-"));
  const marker = join(root, "server.active");
  t.after(() => { if (!existsSync(marker)) rmSync(root, { recursive: true, force: true }); });
  const bin = join(root, "node_modules/@zhtordinary/pi-web-dock/bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(root, "home"));
  const reserved = createServer().listen(0, "127.0.0.1");
  await once(reserved, "listening");
  const { port } = reserved.address();
  const released = once(reserved, "close");
  reserved.close();
  await released;
  const server = "require('node:http').createServer((_, response) => response.end('installed smoke fixture')).listen(Number(process.argv[1]), '127.0.0.1');";
  writeFileSync(join(bin, "pi-web.js"), `
    const { spawn } = require('node:child_process');
    const server = spawn(process.execPath, ['-e', ${JSON.stringify(server)}, process.argv[3]], { cwd: __dirname, stdio: 'inherit' });
    server.on('exit', () => process.exit(0));
  `);
  const result = spawnSync(process.execPath, ["-", root, String(port)], { cwd: root, input: runner, encoding: "utf8", timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /stopped; loopback port released/);
  assert.equal(existsSync(marker), false);
});

test("the guard rejects privileged triggers, persistent credentials and shared caches", () => {
  const current = load(readFileSync(join(workflows, "ci.yml"), "utf8"));
  const cases = [
    (workflow) => { workflow.on.pull_request_target = {}; },
    (workflow) => { workflow.jobs.checks["runs-on"] = "self-hosted"; },
    (workflow) => { workflow.jobs.checks.steps[0].with["persist-credentials"] = true; },
    (workflow) => { workflow.jobs.checks.steps[0].uses = "actions/checkout@v4"; },
    (workflow) => { workflow.jobs.checks.steps[1].with.cache = "npm"; },
    (workflow) => { workflow.jobs.checks.permissions = { contents: "write" }; },
    (workflow) => { workflow.jobs.checks.steps[0].with.token = "${{ secrets.FAKE }}"; },
  ];
  for (const mutate of cases) {
    const candidate = structuredClone(current);
    mutate(candidate);
    assert.throws(() => checkPullRequestWorkflow(candidate));
  }
  const windowsCommandCases = [
    (workflow) => { workflow.jobs["package-windows"].steps.find((step) => step.run === "npm run test:all -- --test-reporter=tap").run = "npm run test:all -- --test-name-pattern=one"; },
    (workflow) => { workflow.jobs["package-windows"].steps.find((step) => step.run === "npm run test:all -- --test-reporter=tap").run = "npm run test:all -- --test-only"; },
    (workflow) => { workflow.jobs["package-windows"].steps.find((step) => step.run === "npm run test:all -- --test-reporter=tap").run = "npm run test:all -- --test-skip-pattern=one"; },
    (workflow) => { workflow.jobs["package-windows"].steps.find((step) => step.run === "npm run test:all -- --test-reporter=tap").run = "npm run test:all -- --test-force-exit"; },
    (workflow) => { workflow.jobs["package-windows"]["continue-on-error"] = true; },
  ];
  for (const mutate of windowsCommandCases) {
    const candidate = structuredClone(current);
    mutate(candidate);
    assert.throws(() => checkWindowsFullTestCommand(candidate));
  }
});
