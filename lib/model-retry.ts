export const DEFAULT_MODEL_MAX_RETRIES = 1;
export const MAX_MODEL_MAX_RETRIES = 5;

export function parseModelMaxRetries(value: unknown, fallback = DEFAULT_MODEL_MAX_RETRIES): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_MODEL_MAX_RETRIES) {
    throw new Error(`Model retry count must be an integer between 0 and ${MAX_MODEL_MAX_RETRIES}`);
  }
  return value;
}
