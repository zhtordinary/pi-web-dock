import assert from "node:assert/strict";
import test from "node:test";
import { checkJobs, checkRemoteRefs, selectRun, verifyMainCi } from "../../.github/scripts/verify-main-ci.mjs";

const sha = "a".repeat(40);
const run = {
  id: 123, run_attempt: 1, workflow_id: 403997330, path: ".github/workflows/ci.yml",
  repository: { id: 1442355854 }, head_repository: { id: 1442355854 }, event: "push",
  head_branch: "main", head_sha: sha, created_at: "2026-01-01T00:00:00Z", status: "completed", conclusion: "success",
};
const common = [
  "Run actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
  "Run actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
  "Run npm install --global npm@11.5.1", "Verify CI lock and toolchain", "Run npm ci",
];
const contracts = {
  checks: ["ubuntu-latest", "Run npm run lint", "Run npx tsc --noEmit", "Run npm run test:all"],
  "checks-macos": ["macos-latest", "Run npm run test:all"],
  "package-linux": ["ubuntu-latest", "Run npm run build", "Run bash .github/scripts/package-smoke.sh"],
  "package-macos": ["macos-latest", "Run npm run build", "Run bash .github/scripts/package-smoke.sh"],
  "package-windows": ["windows-latest", "Run npm run test:all -- --test-reporter=tap", "Run npm run build", "Run bash .github/scripts/package-smoke.sh"],
  e2e: ["ubuntu-latest", "Run npx playwright install --with-deps chromium", "Run npm run build", "Run npm run test:e2e"],
};
const list = (...runs) => ({ total_count: runs.length, workflow_runs: runs });
function jobList() {
  return {
    total_count: 6,
    jobs: Object.entries(contracts).map(([name, [label, ...steps]], index) => ({
      id: index + 1, name, run_id: run.id, run_attempt: run.run_attempt, head_sha: sha,
      status: "completed", conclusion: "success", runner_group_name: "GitHub Actions", labels: [label],
      steps: [...common, ...steps].map((step, position) => ({ name: step, number: position + 1, status: "completed", conclusion: "success" })),
    })),
  };
}
function client(responses, seen = []) {
  return async (url, options) => {
    seen.push({ url, options });
    const value = responses.shift();
    assert.ok(value, "unexpected API request");
    return { ok: value.httpStatus === undefined || value.httpStatus === 200, status: value.httpStatus ?? 200, text: async () => JSON.stringify(value.body ?? value) };
  };
}

test("binds a complete successful main CI attempt and rechecks its identity", async () => {
  const seen = [];
  const result = await verifyMainCi({ sha, token: "synthetic", request: client([list(run), run, jobList(), list(run)], seen) });
  assert.equal(result.runId, 123);
  assert.equal(result.attempt, 1);
  assert.deepEqual(Object.keys(result.jobIds).sort(), Object.keys(contracts).sort());
  assert.equal(seen.length, 4);
  assert.match(seen[0].url, /workflows\/403997330\/runs\?event=push&branch=main/);
  assert.match(seen[2].url, /runs\/123\/attempts\/1\/jobs\?per_page=100$/);
  assert.ok(seen.every(({ options }) => options.redirect === "error"));
});

test("rejects incomplete, stale, failed, or incorrectly scoped runs", () => {
  for (const response of [
    list(), { total_count: 2, workflow_runs: [run] }, { total_count: 100, workflow_runs: Array(100).fill(run) },
    list(run, run), list({ ...run, repository: { id: 1 } }), list({ ...run, head_repository: { id: 1 } }),
    list({ ...run, workflow_id: 1 }), list({ ...run, path: ".github/workflows/other.yml" }),
    list({ ...run, event: "pull_request" }), list({ ...run, head_branch: "other" }),
    list({ ...run, head_sha: "b".repeat(40) }), list({ ...run, status: "in_progress", conclusion: null }),
    list({ ...run, conclusion: "failure" }),
    list(run, { ...run, id: 124, created_at: "2026-01-02T00:00:00Z", conclusion: "failure" }),
  ]) assert.throws(() => selectRun(response, sha), /main CI verification failed/);
});

test("rejects missing, duplicate, partial-rerun, untrusted, or unsuccessful jobs and steps", () => {
  const cases = [
    (v) => { v.jobs.pop(); },
    (v) => { v.jobs[1].name = v.jobs[0].name; },
    (v) => { v.jobs[1].id = v.jobs[0].id; },
    (v) => { v.jobs[0].run_id = 999; },
    (v) => { v.jobs[0].run_attempt = 2; },
    (v) => { v.jobs[0].head_sha = "b".repeat(40); },
    (v) => { v.jobs[0].status = "in_progress"; },
    (v) => { v.jobs[0].conclusion = "skipped"; },
    (v) => { v.jobs[0].runner_group_name = "untrusted"; },
    (v) => { v.jobs[0].labels.push("self-hosted"); },
    (v) => { v.jobs[0].labels = ["windows-latest"]; },
    (v) => { v.jobs[0].steps = v.jobs[0].steps.filter((s) => s.name !== "Verify CI lock and toolchain"); },
    (v) => { v.jobs[0].steps[0].conclusion = "failure"; },
    (v) => { v.jobs[0].steps[1].number = v.jobs[0].steps[0].number; },
    (v) => { v.jobs[0].steps.push({ ...v.jobs[0].steps[0] }); },
  ];
  for (const mutate of cases) {
    const value = jobList();
    mutate(value);
    assert.throws(() => checkJobs(value, run, sha), /main CI verification failed/);
  }
});

test("requires current main and the exact lightweight or annotated release tag", () => {
  const tag = "v0.25.1";
  const main = `${sha}\trefs/heads/main`;
  const ref = `${sha}\trefs/tags/${tag}`;
  checkRemoteRefs(`${main}\n${ref}\n`, sha, tag);
  checkRemoteRefs(`${main}\n${"b".repeat(40)}\trefs/tags/${tag}\n${sha}\trefs/tags/${tag}^{}\n`, sha, tag);
  for (const output of [
    `${main}\n`, `${ref}\n`, `${main}\n${ref}\n${ref}\n`,
    `${main}\n${"b".repeat(40)}\trefs/tags/${tag}\n`,
    `${"b".repeat(40)}\trefs/heads/main\n${ref}\n`,
    `${main}\n${ref}\n${"b".repeat(40)}\trefs/tags/${tag}^{}\n`,
  ]) assert.throws(() => checkRemoteRefs(output, sha, tag), /main CI verification failed/);
});

test("fails closed on API errors, attempt mismatch, or a newer run during verification", async () => {
  const scenarios = [
    [{ httpStatus: 403 }],
    [list(run), { ...run, run_attempt: 2 }],
    [list(run), run, jobList(), list(run, { ...run, id: 124, created_at: "2026-01-02T00:00:00Z" })],
  ];
  for (const responses of scenarios) {
    await assert.rejects(verifyMainCi({ sha, token: "synthetic", request: client(responses) }), /main CI verification failed/);
  }
  await assert.rejects(verifyMainCi({ sha, token: "", request: client([]) }), /invalid request identity/);
});
