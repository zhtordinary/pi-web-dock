// Client-safe display of session usage: the toolbar's stats button and
// popover, and the agent switcher's per-agent rows.

/** 950 · 18k · 1.2M */
export function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(0)}k`;
  return String(value);
}

/** $0.12 · <$0.01 · null when nothing was billed. */
export function formatCostShort(cost: number): string | null {
  if (!(cost > 0)) return null;
  return cost >= 0.01 ? `$${cost.toFixed(2)}` : "<$0.01";
}

/**
 * Every visible amount uses two decimals: $3.33, $0.00, and <$0.01 rather than
 * $0.00 for a nonzero sub-cent charge, which would read as free.
 */
export function formatCostAmount(cost: number, prefix = "$"): string {
  if (!Number.isFinite(cost) || cost <= 0) return `${prefix}0.00`;
  return cost >= 0.01 ? `${prefix}${cost.toFixed(2)}` : `<${prefix}0.01`;
}

/** A partial total is a floor, so it rounds down instead of up. */
export function formatCostLowerBound(cost: number, prefix = "$"): string {
  if (!Number.isFinite(cost) || cost <= 0) return `${prefix}0.00`;
  return cost >= 0.01 ? `≥${prefix}${(Math.floor(cost * 100) / 100).toFixed(2)}` : `<${prefix}0.01`;
}

/** 0s · 42s · 3m 5s · 1h 20m */
export function formatActiveDuration(ms: number): string {
  if (ms <= 0) return "0s";
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}
