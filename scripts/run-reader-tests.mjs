import { spawnSync } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const TEST_ROOTS = ["app", "bin", "components", "hooks", "lib", "public", "scripts", "packages"];
const TEST_PATTERNS = TEST_ROOTS.map((root) => `${root}/**/*.test.mjs`);
const HOST_BOUNDARY_TEST = "scripts/tests/reader-validation-boundary.test.mjs";
const managedValidation = Boolean(process.env.READER_VALIDATION_TMP);
// These are the slow files measured on Debian; keep ordinary release contracts in the fast layer.
const RELEASE_TEST_FILES = new Set([
  "lib/image-generation-catalog.test.mjs",
  "lib/sdk-bundled-package.integration.test.mjs",
  "lib/sync-checkouts.test.mjs",
  "scripts/tests/current-image-package.test.mjs",
  "scripts/tests/reader-release.test.mjs",
]);
const BENCHMARK_TEST_FILES = new Set([
  "lib/session-history-window.benchmark.test.mjs",
  "lib/session-info-performance.test.mjs",
  "scripts/tests/public-vm-g4-extended.test.mjs",
]);
const DEFAULT_CONCURRENCY = String(Math.min(4, availableParallelism()));
const MAX_CONCURRENCY = 32;

function collectTestFiles() {
  const files = [];
  const visit = (directory, prefix) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) visit(path, relative);
      else if (entry.isFile() && entry.name.endsWith(".test.mjs")) files.push(relative);
    }
  };
  for (const root of TEST_ROOTS) {
    if (statSync(root, { throwIfNoEntry: false })?.isDirectory()) visit(root, root);
  }
  return files.sort();
}

function isHostBoundary(file) {
  if (resolve(file) === resolve(HOST_BOUNDARY_TEST)) return true;
  const boundary = statSync(HOST_BOUNDARY_TEST, { throwIfNoEntry: false, bigint: true });
  const candidate = statSync(file, { throwIfNoEntry: false, bigint: true });
  return Boolean(boundary && candidate && boundary.dev === candidate.dev && boundary.ino === candidate.ino);
}

function filesForLayer(layer) {
  if (layer === "all" && !managedValidation) return TEST_PATTERNS;
  const files = collectTestFiles().filter((file) => !managedValidation || !isHostBoundary(file));
  if (layer === "all") return files;
  if (layer === "release") return files.filter((file) => RELEASE_TEST_FILES.has(file));
  if (layer === "benchmark") return files.filter((file) => BENCHMARK_TEST_FILES.has(file));
  return files.filter((file) => !RELEASE_TEST_FILES.has(file) && !BENCHMARK_TEST_FILES.has(file));
}

function readConcurrency(value, source) {
  if (!/^[1-9][0-9]*$/.test(value)) {
    throw new Error(`${source} must be a positive integer`);
  }
  const concurrency = Number(value);
  if (!Number.isSafeInteger(concurrency) || concurrency > MAX_CONCURRENCY) {
    throw new Error(`${source} must be between 1 and ${MAX_CONCURRENCY}`);
  }
  return concurrency;
}

function resolveLayer(extraArgs) {
  let layer = "fast";
  const passthrough = [];
  for (let index = 0; index < extraArgs.length; index += 1) {
    const argument = extraArgs[index];
    if (argument === "--layer") {
      const value = extraArgs[index + 1];
      if (value === undefined) throw new Error("--layer requires a value");
      layer = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--layer=")) {
      layer = argument.slice("--layer=".length);
      continue;
    }
    passthrough.push(argument);
  }
  if (!["fast", "release", "benchmark", "all"].includes(layer)) {
    throw new Error(`test layer must be one of fast, release, benchmark, all (received ${layer})`);
  }
  return { layer, passthrough };
}

function resolveConcurrency(extraArgs) {
  let explicit;
  const passthrough = [];
  for (let index = 0; index < extraArgs.length; index += 1) {
    const argument = extraArgs[index];
    if (argument === "--test-concurrency") {
      const value = extraArgs[index + 1];
      if (value === undefined) {
        throw new Error("--test-concurrency requires a value");
      }
      explicit = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("--test-concurrency=")) {
      explicit = argument.slice("--test-concurrency=".length);
      continue;
    }
    passthrough.push(argument);
  }
  const value = explicit ?? process.env.PI_READER_TEST_CONCURRENCY ?? DEFAULT_CONCURRENCY;
  return { concurrency: readConcurrency(value, "test concurrency"), passthrough };
}

const extraArgs = process.argv.slice(2);
const separator = extraArgs.indexOf("--");
const runnerArgs = separator < 0 ? extraArgs : extraArgs.slice(0, separator);
let resolved;
let layer;
let testFiles;
try {
  ({ layer, passthrough: resolved } = resolveLayer(runnerArgs));
  testFiles = separator < 0 ? filesForLayer(layer) : extraArgs.slice(separator + 1);
  if (testFiles.length === 0) throw new Error(separator >= 0 ? "-- requires at least one test file" : `test layer ${layer} has no test files`);
  if (separator >= 0) {
    for (const file of testFiles) {
      if (managedValidation && isHostBoundary(file)) throw new Error("Boundary self-test must run through the host supervisor");
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(`Explicit test file does not exist: ${file}`);
    }
  }
  const concurrency = resolveConcurrency(resolved);
  resolved = concurrency;
} catch (error) {
  console.error(`Reader test configuration error: ${error.message}`);
  process.exitCode = 2;
  process.exit();
}

// Node expands CLI test arguments as globs; parameter-route names must stay literal.
const patterns = separator < 0 && layer === "all" && !managedValidation
  ? testFiles
  : testFiles.map((file) => resolve(file).replace(/[*?\[\]{}()]/g, (char) => `[${char}]`));
const testTempRoot = mkdtempSync(join(tmpdir(), "pi-web-reader-tests-"));
const childEnv = { ...process.env, TMPDIR: testTempRoot, TMP: testTempRoot, TEMP: testTempRoot };
delete childEnv.NODE_TEST_CONTEXT;
const child = spawnSync(process.execPath, [
  "--experimental-strip-types",
  "--test",
  `--test-concurrency=${resolved.concurrency}`,
  ...resolved.passthrough,
  "--",
  ...patterns,
], {
  stdio: "inherit",
  env: childEnv,
});

let exitCode;
let signal;
if (child.error) {
  console.error(`Reader test runner failed to start: ${child.error.message}`);
  exitCode = 1;
} else if (child.signal) {
  signal = child.signal;
  exitCode = 1;
} else {
  exitCode = child.status ?? 1;
}

// The validation owner removes its temporary root after observing namespace exit.
if (process.env.READER_VALIDATION_TMP !== tmpdir()) {
  try {
    rmSync(testTempRoot, { recursive: true, force: true });
  } catch (error) {
    console.error(`Reader test temporary root retained: ${testTempRoot}; ${error.message}`);
    exitCode = exitCode === 0 ? 1 : exitCode;
  }
}

if (signal) {
  process.kill(process.pid, signal);
} else {
  process.exitCode = exitCode;
}
