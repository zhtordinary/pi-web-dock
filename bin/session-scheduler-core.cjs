/* eslint-disable @typescript-eslint/no-require-imports */
"use strict";

const { DateTimeFormat } = Intl;

const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 31_536_000_000;
const MAX_RUNS = 10_000;
const DEFAULT_MAX_RUNS = 100;
const CRON_MINUTES = [0, 59];
const CRON_HOURS = [0, 23];
const CRON_DOM = [1, 31];
const CRON_MONTH = [1, 12];
const CRON_DOW = [0, 7];
const ISO_LOCAL_RE = /^(\d{4,6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/;
const ISO_ZONED_RE = /^(\d{4,6})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/i;

function isRecord(value) { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function assertString(value, label, max = 512) {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) throw new Error(`${label} must be a non-empty string`);
  return value.trim();
}
function assertInteger(value, label) { if (!Number.isInteger(value)) throw new Error(`${label} must be an integer`); return value; }
function daysInMonth(year, month) { return new Date(Date.UTC(year, month, 0)).getUTCDate(); }
function validCalendarDate(year, month, day) {
  return Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)
    && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}
function validTime(hour, minute, second = 0, millisecond = 0) {
  return Number.isInteger(hour) && hour >= 0 && hour <= 23
    && Number.isInteger(minute) && minute >= 0 && minute <= 59
    && Number.isInteger(second) && second >= 0 && second <= 59
    && Number.isInteger(millisecond) && millisecond >= 0 && millisecond <= 999;
}
function currentHostTimezone() { return new DateTimeFormat().resolvedOptions().timeZone || "UTC"; }
function assertTimezone(timezone) {
  const value = timezone == null ? currentHostTimezone() : assertString(timezone, "timezone", 128);
  try { new DateTimeFormat("en-US", { timeZone: value }).format(); }
  catch { throw new Error(`invalid timezone: ${value}`); }
  return value;
}
function resolveNow(input) {
  const candidate = typeof input === "function" ? input() : input;
  const value = candidate instanceof Date ? candidate.getTime() : candidate == null ? Date.now() : candidate;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) throw new Error("clock returned an invalid time");
    return parsed;
  }
  if (!Number.isFinite(value)) throw new Error("clock returned an invalid time");
  return value;
}
function clockNow(options) {
  if (isRecord(options)) return resolveNow(options.now ?? options.clock ?? options.currentTime);
  return resolveNow(options);
}
function iso(value) { return new Date(resolveNow(value)).toISOString(); }
function datePartsInTimezone(timestamp, timezone) {
  const parts = new DateTimeFormat("en-US", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.filter(part => part.type !== "literal").map(part => [part.type, part.value]));
  return { year: Number(values.year), month: Number(values.month), day: Number(values.day), hour: Number(values.hour), minute: Number(values.minute), second: Number(values.second) };
}
function localPartsKey(parts) { return [parts.year, parts.month, parts.day, parts.hour, parts.minute, parts.second].join("-"); }
function wallTimestamp(parts) { return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second || 0, parts.millisecond || 0); }
function timezoneOffsetAt(timestamp, timezone) {
  const parts = datePartsInTimezone(timestamp, timezone);
  return wallTimestamp(parts) - timestamp;
}
function possibleInstantsForLocal(parts, timezone) {
  if (!validCalendarDate(parts.year, parts.month, parts.day) || !validTime(parts.hour, parts.minute, parts.second || 0, parts.millisecond || 0)) return [];
  const wall = wallTimestamp(parts);
  const offsets = new Set();
  // A timezone can change offset close to the requested wall time. Sampling a
  // generous window finds both sides of ordinary DST folds without a tzdata
  // dependency. The final formatter round-trip rejects nonexistent wall times.
  for (let hour = -72; hour <= 72; hour += 1) offsets.add(timezoneOffsetAt(wall + hour * 3_600_000, timezone));
  const matches = [];
  for (const offset of offsets) {
    const timestamp = wall - offset;
    const formatted = datePartsInTimezone(timestamp, timezone);
    if (formatted.year === parts.year && formatted.month === parts.month && formatted.day === parts.day
      && formatted.hour === parts.hour && formatted.minute === parts.minute && formatted.second === (parts.second || 0)) {
      const candidate = timestamp + (parts.millisecond || 0);
      if (!matches.includes(candidate)) matches.push(candidate);
    }
  }
  return matches.sort((left, right) => left - right);
}
function localDateAdd(parts, days) {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day) + days * 86_400_000);
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
function parseLocalDateTime(value, timezone, label) {
  const match = ISO_LOCAL_RE.exec(assertString(value, label, 128));
  if (!match) throw new Error(`${label} must be an ISO-8601 local date-time without an offset`);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText] = match;
  const year = Number(yearText); const month = Number(monthText); const day = Number(dayText);
  const hour = Number(hourText); const minute = Number(minuteText); const second = Number(secondText || 0);
  const millisecond = Number((fractionText || "").slice(0, 3).padEnd(3, "0") || 0);
  if (!validCalendarDate(year, month, day) || !validTime(hour, minute, second, millisecond)) throw new Error(`${label} is not a valid calendar date`);
  const parts = { year, month, day, hour, minute, second, millisecond };
  const instants = possibleInstantsForLocal(parts, timezone);
  if (!instants.length) throw new Error(`${label} is a nonexistent local time in timezone ${timezone}`);
  return { value: new Date(instants[0]).toISOString(), parts, ambiguous: instants.length > 1 };
}
function parseExplicitInstant(value, label) {
  const text = assertString(value, label, 128);
  const match = ISO_ZONED_RE.exec(text);
  if (!match) throw new Error(`${label} must be an ISO-8601 date-time with Z or an explicit offset`);
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText, zone] = match;
  const year = Number(yearText); const month = Number(monthText); const day = Number(dayText);
  const hour = Number(hourText); const minute = Number(minuteText); const second = Number(secondText || 0);
  const millisecond = Number((fractionText || "").slice(0, 3).padEnd(3, "0") || 0);
  if (!validCalendarDate(year, month, day) || !validTime(hour, minute, second, millisecond)) throw new Error(`${label} is not a valid calendar date`);
  const offset = zone.toUpperCase() === "Z" ? 0 : (() => {
    const sign = zone[0] === "-" ? -1 : 1; const digits = zone.slice(1).replace(":", "");
    const hours = Number(digits.slice(0, 2)); const minutes = Number(digits.slice(2, 4));
    if (hours > 23 || minutes > 59) throw new Error(`${label} has an invalid UTC offset`);
    return sign * (hours * 60 + minutes) * 60_000;
  })();
  const timestamp = Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offset;
  if (!Number.isFinite(timestamp)) throw new Error(`${label} is outside the supported date range`);
  return new Date(timestamp).toISOString();
}
function parseAtTime(value, timezone, label = "at") {
  const text = assertString(value, label, 128);
  if (ISO_ZONED_RE.test(text)) return parseExplicitInstant(text, label);
  if (timezone == null) throw new Error(`${label} without an offset requires an explicit IANA timezone`);
  return parseLocalDateTime(text, assertTimezone(timezone), label).value;
}
function normalizeRangePart(part, min, max, label) {
  const [base, stepText] = part.split("/");
  if (part.split("/").length > 2 || (stepText !== undefined && !/^\d+$/.test(stepText))) throw new Error(`${label} has an invalid step`);
  const step = stepText === undefined ? 1 : Number(stepText);
  if (step < 1) throw new Error(`${label} step must be positive`);
  let start; let end;
  if (base === "*") { start = min; end = max; }
  else if (/^\d+$/.test(base)) { start = Number(base); end = stepText === undefined ? start : max; }
  else {
    const range = /^(\d+)-(\d+)$/.exec(base);
    if (!range) throw new Error(`${label} has an invalid range`);
    start = Number(range[1]); end = Number(range[2]);
  }
  if (start < min || start > max || end < min || end > max || start > end) throw new Error(`${label} is outside its allowed range`);
  const values = []; for (let value = start; value <= end; value += step) values.push(value);
  return values;
}
function parseCronField(text, min, max, label, normalize = value => value) {
  if (typeof text !== "string" || text === "") throw new Error(`${label} is empty`);
  const values = new Set();
  for (const part of text.split(",")) {
    if (!part) throw new Error(`${label} contains an empty list item`);
    for (const value of normalizeRangePart(part, min, max, label)) values.add(normalize(value));
  }
  if (!values.size) throw new Error(`${label} has no values`);
  return values;
}
function parseCron(expression) {
  const text = assertString(expression, "cron", 512);
  const fields = text.split(/\s+/);
  if (fields.length !== 5) throw new Error("cron must contain exactly 5 fields: minute hour day-of-month month day-of-week");
  const domWildcard = fields[2] === "*";
  const dowWildcard = fields[4] === "*";
  return {
    expression: text,
    fields: fields.slice(),
    minutes: parseCronField(fields[0], ...CRON_MINUTES, "cron minute"),
    hours: parseCronField(fields[1], ...CRON_HOURS, "cron hour"),
    daysOfMonth: parseCronField(fields[2], ...CRON_DOM, "cron day-of-month"),
    months: parseCronField(fields[3], ...CRON_MONTH, "cron month"),
    daysOfWeek: parseCronField(fields[4], ...CRON_DOW, "cron day-of-week", value => value === 7 ? 0 : value),
    domWildcard, dowWildcard,
  };
}
function cronMatchesDate(cron, date) {
  if (!cron.months.has(date.month)) return false;
  const dayOfWeek = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  const dom = cron.daysOfMonth.has(date.day); const dow = cron.daysOfWeek.has(dayOfWeek);
  if (cron.domWildcard && cron.dowWildcard) return true;
  if (cron.domWildcard) return dow;
  if (cron.dowWildcard) return dom;
  return dom || dow;
}
function nextCronRunAt(expressionOrParsed, nowInput, timezoneInput) {
  const cron = typeof expressionOrParsed === "string" ? parseCron(expressionOrParsed) : expressionOrParsed;
  if (!cron || !cron.minutes || !cron.hours) throw new Error("cron expression is required");
  const timezone = assertTimezone(timezoneInput || cron.timezone);
  const now = clockNow(nowInput);
  const current = datePartsInTimezone(now, timezone);
  let day = { year: current.year, month: current.month, day: current.day };
  // Start at the next local minute. This enforces strict > now and prevents a
  // repeated DST wall minute from being selected twice: the earlier valid fold
  // is canonical, and a late-fold now skips that wall minute entirely.
  const firstWall = wallTimestamp({ ...current, second: 0, millisecond: 0 }) + 60_000;
  const firstDate = new Date(firstWall);
  day = { year: firstDate.getUTCFullYear(), month: firstDate.getUTCMonth() + 1, day: firstDate.getUTCDate() };
  let firstMinute = firstDate.getUTCHours() * 60 + firstDate.getUTCMinutes();
  for (let dayCount = 0; dayCount <= 3660; dayCount += 1) {
    if (cron.months.has(day.month) && cronMatchesDate(cron, day)) {
      const startHour = Math.floor(firstMinute / 60);
      for (const hour of [...cron.hours].sort((a, b) => a - b)) {
        if (hour < startHour) continue;
        const startMinute = hour === startHour ? firstMinute % 60 : 0;
        for (const minute of [...cron.minutes].sort((a, b) => a - b)) {
          if (minute < startMinute) continue;
          const local = { ...day, hour, minute, second: 0, millisecond: 0 };
          const candidates = possibleInstantsForLocal(local, timezone);
          // Only the earliest occurrence of a repeated wall time is valid.
          // Nonexistent spring-forward local times return no candidate.
          const candidate = candidates[0];
          if (candidate !== undefined && candidate > now) return new Date(candidate).toISOString();
        }
      }
    }
    day = localDateAdd(day, 1); firstMinute = 0;
  }
  throw new Error("cron expression has no occurrence within the supported horizon");
}
function normalizeMode(value) {
  const mode = value?.mode ?? value?.type;
  if (!["interval", "cron", "at"].includes(mode)) throw new Error("schedule mode must be interval, cron or at");
  return mode;
}
function normalizeScheduleSpec(input, options = {}) {
  if (!isRecord(input)) throw new Error("schedule specification is required");
  const now = clockNow(options.now ?? options.clock ?? input.now);
  const mode = normalizeMode(input);
  const timezone = mode === "cron" || (mode === "at" && input.timezone !== undefined) ? assertTimezone(input.timezone) : input.timezone == null ? undefined : assertTimezone(input.timezone);
  const trigger = mode === "interval"
    ? { mode, intervalMs: (() => { const value = input.intervalMs ?? input.interval; assertInteger(value, "intervalMs"); if (value < MIN_INTERVAL_MS || value > MAX_INTERVAL_MS) throw new Error(`intervalMs must be between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS}`); return value; })(), ...(input.startAt !== undefined ? { startAt: parseExplicitInstant(input.startAt, "startAt") } : {}) }
    : mode === "cron"
      ? { mode, cron: parseCron(input.cron ?? input.expression), timezone }
      : { mode, at: parseAtTime(input.at ?? input.time ?? input.runAt, timezone, "at"), timezone: input.timezone === undefined ? undefined : timezone };
  if (mode === "at" && Date.parse(trigger.at) <= now) throw new Error("at must be strictly in the future");
  if (trigger.startAt && Date.parse(trigger.startAt) <= now && mode === "interval") {
    // A stale startAt is safe: it does not create a backlog; the first next run
    // is calculated from the current clock. Keep the original declaration.
  }
  const maxRuns = mode === "at" ? (() => { if (input.maxRuns !== undefined && input.maxRuns !== 1) throw new Error("at schedules have maxRuns fixed at 1"); return 1; })() : input.maxRuns === undefined ? DEFAULT_MAX_RUNS : (() => { assertInteger(input.maxRuns, "maxRuns"); if (input.maxRuns < 1 || input.maxRuns > MAX_RUNS) throw new Error(`maxRuns must be between 1 and ${MAX_RUNS}`); return input.maxRuns; })();
  const misfirePolicy = input.misfirePolicy === undefined ? (mode === "at" ? "fire_once" : "skip") : input.misfirePolicy;
  if (!["skip", "fire_once"].includes(misfirePolicy)) throw new Error("misfirePolicy must be skip or fire_once");
  const overlapPolicy = input.overlapPolicy === undefined ? (mode === "at" ? "coalesce" : "skip") : input.overlapPolicy;
  if (!["skip", "coalesce"].includes(overlapPolicy)) throw new Error("overlapPolicy must be skip or coalesce");
  const endAt = input.endAt === undefined ? null : (() => {
    const value = input.timezone === undefined ? parseExplicitInstant(input.endAt, "endAt") : parseAtTime(input.endAt, timezone, "endAt");
    if (Date.parse(value) <= now) throw new Error("endAt must be in the future");
    return value;
  })();
  const misfireGraceMs = input.misfireGraceMs === undefined ? null : (() => { assertInteger(input.misfireGraceMs, "misfireGraceMs"); if (input.misfireGraceMs < 0 || input.misfireGraceMs > MAX_INTERVAL_MS) throw new Error("misfireGraceMs is outside its allowed range"); return input.misfireGraceMs; })();
  const normalized = {
    ...trigger,
    ...(timezone !== undefined ? { timezone } : {}),
    maxRuns,
    endAt,
    misfirePolicy,
    overlapPolicy,
    ...(misfireGraceMs === null ? {} : { misfireGraceMs }),
  };
  const nextRunAt = calculateNextRunAt(normalized, now);
  if (!nextRunAt) throw new Error("schedule has no future occurrence");
  normalized.nextRunAt = nextRunAt;
  return normalized;
}
function calculateNextRunAt(schedule, nowInput, options = {}) {
  const now = clockNow(nowInput);
  const mode = normalizeMode(schedule);
  if (mode === "interval") {
    const intervalMs = schedule.intervalMs ?? schedule.interval;
    assertInteger(intervalMs, "intervalMs");
    if (intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) throw new Error(`intervalMs must be between ${MIN_INTERVAL_MS} and ${MAX_INTERVAL_MS}`);
    const start = schedule.startAt ? Date.parse(parseExplicitInstant(schedule.startAt, "startAt")) : now + intervalMs;
    const next = start > now ? start : start + (Math.floor((now - start) / intervalMs) + 1) * intervalMs;
    return new Date(next).toISOString();
  }
  if (mode === "at") {
    const at = Date.parse(schedule.at ?? schedule.time ?? schedule.runAt);
    if (!Number.isFinite(at) || at <= now) return null;
    return new Date(at).toISOString();
  }
  return nextCronRunAt(schedule.cron?.expression ?? schedule.cron ?? schedule.expression, now, schedule.timezone);
}
function scheduleFingerprint(spec) {
  const normalized = clone(spec); delete normalized.nextRunAt; delete normalized.createdAt; delete normalized.updatedAt;
  return JSON.stringify(Object.fromEntries(Object.keys(normalized).sort().map(key => [key, normalized[key]])));
}

module.exports = {
  MIN_INTERVAL_MS, MAX_INTERVAL_MS, MAX_RUNS, DEFAULT_MAX_RUNS,
  currentHostTimezone, assertTimezone, parseCron, parseAtTime, parseExplicitInstant,
  possibleInstantsForLocal, datePartsInTimezone, cronMatchesDate, nextCronRunAt,
  calculateNextRunAt, normalizeScheduleSpec, scheduleFingerprint, iso,
  parseCronExpression: parseCron, computeNextRunAt: calculateNextRunAt, nextRunAt: calculateNextRunAt,
  validateSchedule: normalizeScheduleSpec,
};
