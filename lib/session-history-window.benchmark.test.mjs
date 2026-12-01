import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const benchmark = fileURLToPath(new URL("./session-history-window.benchmark.mjs", import.meta.url));

test("150 MiB cold-window benchmark reports counted sequential and real concurrent metrics", () => {
  const output = execFileSync(process.execPath, ["--expose-gc", benchmark], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const report = JSON.parse(output.trim().split("\n").at(-1));
  assert.ok(report.fileBytes >= 150 * 1024 * 1024);
  assert.match(report.sourceIdentity.sourceSha, /^[0-9a-f]{40}$/);
  // Public VM source packs are intentionally shallow; a parent commit is not a public input.
  if (report.sourceIdentity.productionSha !== null) {
    assert.match(report.sourceIdentity.productionSha, /^[0-9a-f]{40}$/);
  }
  for (const sample of [report.baseline, report.asyncFull, report.baselineConcurrent, report.optimized, report.concurrent]) {
    if (!sample) continue;
    for (const key of ["fileBytes", "readBytes", "parsedRows", "cpuUs", "elapsedMs", "heapPeak", "heapRetained"]) {
      assert.equal(typeof sample[key], "number", `${sample.name}.${key}`);
    }
  }
  assert.equal(report.asyncFull.readBytes, report.fileBytes);
  assert.equal(report.asyncFull.parsedRows, report.baseline.parsedRows);
  assert.ok(report.asyncFull.eventLoopTicks > 0, "async metadata scan must yield to the event loop");
  assert.equal(report.baseline.eventLoopTicks, 0, "sync baseline must block the event loop during its read");
  assert.equal(report.baselineConcurrent.actualConcurrency, true);
  assert.equal(report.baselineConcurrent.requestCount, 4);
  assert.equal(report.concurrent.actualConcurrency, true);
  assert.equal(report.concurrent.requestCount, 4);
  if (report.optimized) {
    assert.ok(report.optimized.parsedRows < report.baseline.parsedRows);
    assert.ok(report.optimized.parseCpuUs < report.baseline.parseCpuUs);
    assert.ok(report.concurrent.parsedRows < report.baselineConcurrent.parsedRows);
    assert.ok(report.concurrent.parseCpuUs < report.baselineConcurrent.parseCpuUs);
    assert.ok(report.optimized.readBytes >= report.baseline.readBytes, "metadata equivalence scan must report its full prefix IO");
  } else {
    assert.equal(report.productionPath, "full-snapshot-only");
  }
  console.log(JSON.stringify(report));
});
