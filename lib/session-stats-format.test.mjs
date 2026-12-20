import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { formatActiveDuration, formatCompactCount, formatCostAmount, formatCostLowerBound, formatCostShort } = await jiti.import("./session-stats-format.ts");

test("formats counts, costs and durations as the stats toolbar shows them", () => {
  assert.equal(formatCompactCount(950), "950");
  assert.equal(formatCompactCount(18_400), "18k");
  assert.equal(formatCompactCount(1_240_000), "1.2M");
  assert.equal(formatCostShort(0), null);
  assert.equal(formatCostShort(0.004), "<$0.01");
  assert.equal(formatCostShort(0.456), "$0.46");
  assert.equal(formatActiveDuration(0), "0s");
  assert.equal(formatActiveDuration(42_000), "42s");
  assert.equal(formatActiveDuration(185_000), "3m 5s");
  assert.equal(formatActiveDuration(4_800_000), "1h 20m");
});

test("visible amounts keep two decimals and never round a real charge down to free", () => {
  assert.equal(formatCostAmount(3.3308), "$3.33");
  assert.equal(formatCostAmount(0.028441), "$0.03");
  assert.equal(formatCostAmount(0.0022), "<$0.01");
  assert.equal(formatCostAmount(0), "$0.00");
  assert.equal(formatCostAmount(Number.NaN), "$0.00");
  assert.equal(formatCostAmount(1.005, "CNY "), "CNY 1.00");
  // A partial total is a floor: never round up into claiming more than was priced.
  assert.equal(formatCostLowerBound(3.339), "≥$3.33");
  assert.equal(formatCostLowerBound(0.0022), "<$0.01");
  assert.equal(formatCostLowerBound(0), "$0.00");
});
