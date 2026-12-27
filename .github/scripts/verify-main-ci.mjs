import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const repository = "zhtordinary/pi-web-dock";
const repositoryId = 1442355854;
const workflowId = 403997330;
const workflowPath = ".github/workflows/ci.yml";
export const workflowSha256 = "b587dfd9c37a1f12b78ea54d123cebf6ded929e971e5eea6fb9e3314c307d717";
const nodeVersion = "26.4.0";
const npmVersion = "11.5.1";
const checkout = "Run actions/checkout@11d5960a326750d5838078e36cf38b85af677262";
const setupNode = "Run actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020";
const common = [checkout, setupNode, "Run npm install --global npm@11.5.1", "Verify CI lock and toolchain", "Run npm ci"];
const jobs = {
  checks: ["ubuntu-latest", "Run npm run lint", "Run npx tsc --noEmit", "Run npm run test:all"],
  "checks-macos": ["macos-latest", "Run npm run test:all"],
  "package-linux": ["ubuntu-latest", "Run npm run build", "Run bash .github/scripts/package-smoke.sh"],
  "package-macos": ["macos-latest", "Run npm run build", "Run bash .github/scripts/package-smoke.sh"],
  "package-windows": ["windows-latest", "Run npm run test:all -- --test-reporter=tap", "Run npm run build", "Run bash .github/scripts/package-smoke.sh"],
  e2e: ["ubuntu-latest", "Run npx playwright install --with-deps chromium", "Run npm run build", "Run npm run test:e2e"],
};
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const fail = (message) => { throw new Error(`main CI verification failed: ${message}`); };
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

function runIdentity(run, sha) {
  if (!run || !positiveInteger(run.id) || !positiveInteger(run.run_attempt)
    || run.workflow_id !== workflowId || run.path !== workflowPath
    || run.repository?.id !== repositoryId || run.head_repository?.id !== repositoryId
    || run.event !== "push" || run.head_branch !== "main" || run.head_sha !== sha
    || !Number.isFinite(Date.parse(run.created_at))) fail("run identity mismatch");
}

export function selectRun(response, sha) {
  if (!response || !Number.isSafeInteger(response.total_count) || response.total_count < 1
    || response.total_count >= 100 || !Array.isArray(response.workflow_runs)
    || response.workflow_runs.length !== response.total_count) fail("missing or incomplete run list");
  const ids = new Set();
  for (const run of response.workflow_runs) {
    runIdentity(run, sha);
    if (ids.has(run.id)) fail("duplicate run");
    ids.add(run.id);
  }
  const latest = [...response.workflow_runs].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)[0];
  if (latest.status !== "completed" || latest.conclusion !== "success") fail("latest run has not succeeded");
  return latest;
}

export function checkJobs(response, run, sha) {
  if (!response || response.total_count !== Object.keys(jobs).length || !Array.isArray(response.jobs)
    || response.jobs.length !== response.total_count) fail("missing, extra, or incomplete jobs");
  const seen = new Set();
  const seenIds = new Set();
  for (const job of response.jobs) {
    const contract = jobs[job.name];
    if (!Object.hasOwn(jobs, job.name) || seen.has(job.name) || !positiveInteger(job.id) || seenIds.has(job.id) || job.run_id !== run.id
      || job.run_attempt !== run.run_attempt || job.head_sha !== sha
      || job.status !== "completed" || job.conclusion !== "success"
      || job.runner_group_name !== "GitHub Actions" || !Array.isArray(job.labels)
      || !job.labels.includes(contract[0]) || job.labels.includes("self-hosted")
      || !Array.isArray(job.steps)) fail("job identity or status mismatch");
    seen.add(job.name);
    seenIds.add(job.id);
    let previous = -1;
    for (const name of [...common, ...contract.slice(1)]) {
      const matches = job.steps.filter((step) => step.name === name);
      if (matches.length !== 1 || matches[0].status !== "completed" || matches[0].conclusion !== "success"
        || !positiveInteger(matches[0].number) || matches[0].number <= previous) fail("required job step missing, unordered, or unsuccessful");
      previous = matches[0].number;
    }
  }
}

export async function verifyMainCi({ sha, token, request = fetch }) {
  if (!/^[0-9a-f]{40}$/.test(sha) || typeof token !== "string" || !token) fail("invalid request identity");
  const base = `https://api.github.com/repos/${repository}/actions`;
  const listUrl = `${base}/workflows/${workflowId}/runs?event=push&branch=main&head_sha=${sha}&per_page=100`;
  async function get(url) {
    const response = await request(url, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) fail(`GitHub API returned HTTP ${response.status}`);
    const text = await response.text();
    if (Buffer.byteLength(text) > 2 * 1024 * 1024) fail("GitHub API response is too large");
    try { return JSON.parse(text); } catch { fail("GitHub API returned invalid JSON"); }
  }
  const run = selectRun(await get(listUrl), sha);
  const attempt = await get(`${base}/runs/${run.id}/attempts/${run.run_attempt}`);
  runIdentity(attempt, sha);
  if (attempt.id !== run.id || attempt.run_attempt !== run.run_attempt
    || attempt.status !== "completed" || attempt.conclusion !== "success") fail("attempt changed or is not successful");
  const result = await get(`${base}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`);
  checkJobs(result, run, sha);
  const current = selectRun(await get(listUrl), sha);
  if (current.id !== run.id || current.run_attempt !== run.run_attempt) fail("latest run or attempt changed");
  return { runId: run.id, attempt: run.run_attempt, jobIds: Object.fromEntries(result.jobs.map((job) => [job.name, job.id])) };
}

export function checkRemoteRefs(output, sha, tag) {
  const tagRef = `refs/tags/${tag}`;
  const expected = new Set(["refs/heads/main", tagRef, `${tagRef}^{}`]);
  const refs = new Map();
  for (const line of output.trim().split("\n")) {
    const match = /^([0-9a-f]{40})\t([^\s]+)$/.exec(line);
    if (!match || !expected.has(match[2]) || refs.has(match[2])) fail("invalid remote ref response");
    refs.set(match[2], match[1]);
  }
  if (refs.get("refs/heads/main") !== sha || !refs.has(tagRef) || (refs.get(`${tagRef}^{}`) ?? refs.get(tagRef)) !== sha) fail("main or release tag changed");
}

function verifyRemoteRefs(sha, tag) {
  const tagRef = `refs/tags/${tag}`;
  const gitEnv = { ...process.env };
  delete gitEnv.GITHUB_TOKEN;
  const output = execFileSync("git", ["ls-remote", "--exit-code", "https://github.com/zhtordinary/pi-web-dock.git", "refs/heads/main", tagRef, `${tagRef}^{}`], {
    encoding: "utf8", timeout: 15_000, env: { ...gitEnv, GIT_TERMINAL_PROMPT: "0" },
  });
  checkRemoteRefs(output, sha, tag);
}

function sourceIdentity(sha) {
  const gitEnv = { ...process.env };
  delete gitEnv.GITHUB_TOKEN;
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", env: gitEnv }).trim();
  if (head !== sha) fail("checkout does not match the release commit");
  const blobs = {};
  for (const path of [workflowPath, "package-lock.json"]) {
    const committed = execFileSync("git", ["show", `${sha}:${path}`], { maxBuffer: 16 * 1024 * 1024, env: gitEnv });
    const working = readFileSync(path);
    if (!committed.equals(working)) fail(`${path} differs from the release commit`);
    blobs[path] = sha256(committed);
  }
  if (blobs[workflowPath] !== workflowSha256) fail("CI workflow does not match the reviewed contract");
  return blobs;
}

async function main() {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_API_URL !== "https://api.github.com"
    || env.GITHUB_REPOSITORY !== repository || env.GITHUB_REPOSITORY_ID !== String(repositoryId)
    || env.GITHUB_EVENT_NAME !== "push" || env.GITHUB_REF_TYPE !== "tag"
    || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(env.GITHUB_REF_NAME ?? "")
    || env.GITHUB_REF !== `refs/tags/${env.GITHUB_REF_NAME}` || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? "")) fail("unexpected GitHub release context");
  if (process.versions.node !== nodeVersion
    || execFileSync("npm", ["--version"], { encoding: "utf8" }).trim() !== npmVersion) fail("release toolchain mismatch");
  const source = sourceIdentity(env.GITHUB_SHA);
  verifyRemoteRefs(env.GITHUB_SHA, env.GITHUB_REF_NAME);
  const ci = await verifyMainCi({ sha: env.GITHUB_SHA, token: env.GITHUB_TOKEN });
  verifyRemoteRefs(env.GITHUB_SHA, env.GITHUB_REF_NAME);
  console.log(JSON.stringify({ repository, commit: env.GITHUB_SHA, workflowId, workflowSha256: source[workflowPath], lockSha256: source["package-lock.json"], nodeVersion, npmVersion, ...ci }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
