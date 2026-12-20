/**
 * A tool call's arguments as flat fields for the expanded tool card.
 *
 * The rule is structural: all arguments or none. Nested values stay in JSON so
 * the expanded card never silently hides part of a tool request.
 */

import { shortenPath } from "./display-path";

export interface ToolField {
  key: string;
  value: string;
  multiline: boolean;
}

export const EMPTY_FIELD_VALUE = "(empty)";

export function toolFieldsOfInput(input: unknown): ToolField[] | null {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return null;
  const entries = Object.entries(input);
  if (entries.length === 0) return null;

  const fields: ToolField[] = [];
  for (const [key, value] of entries) {
    if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
    const text = value === null ? "null" : String(value);
    fields.push({ key, value: text, multiline: text.includes("\n") });
  }
  return fields;
}

const PREVIEW_MAX = 120;

function primitiveText(value: unknown): string | null {
  if (typeof value === "string") return value.trim() ? value : null;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return null;
}

function firstRankText(value: unknown, separator = ", "): string | null {
  if (!Array.isArray(value)) return primitiveText(value);
  if (value.length === 0 || !value.every((item) => item === null || typeof item !== "object")) return null;
  const items = value.map(primitiveText).filter((text): text is string => text !== null);
  return items.length > 0 ? items.join(separator) : null;
}

function nestedText(value: unknown): string | null {
  if (Array.isArray(value)) {
    const items = value.map((item) => primitiveText(item) ?? nestedText(item)).filter((text): text is string => text !== null);
    return items.length > 0 ? items.join(", ") : null;
  }
  if (value && typeof value === "object") {
    for (const inner of Object.values(value)) {
      const text = firstRankText(inner) ?? nestedText(inner);
      if (text !== null) return text;
    }
  }
  return null;
}

const HOME_SHORTENED_TOOLS = new Set(["read", "edit", "write", "ls"]);

/** The one-line, display-only summary after a tool name. */
export function toolInputPreview(input: unknown, resultPatchPath: string | null = null, toolName?: string): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  const clip = (text: string) => {
    if (text.length <= PREVIEW_MAX) return text;
    const last = text.charCodeAt(PREVIEW_MAX - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? PREVIEW_MAX - 1 : PREVIEW_MAX);
  };
  if (toolName === "grep" || toolName === "find") {
    const pattern = firstRankText(record.pattern);
    if (pattern !== null) return clip(pattern);
  }
  for (const key of ["command", "path", "file_path"]) {
    const text = firstRankText(record[key], key === "command" ? " " : ", ");
    if (text !== null) return clip(key !== "command" && toolName && HOME_SHORTENED_TOOLS.has(toolName) ? shortenPath(text) : text);
  }
  if (resultPatchPath) return clip(resultPatchPath);
  for (const key of ["pattern", "query"]) {
    const text = firstRankText(record[key]);
    if (text !== null) return clip(text);
  }
  const values = Object.values(record);
  for (const value of values) {
    const text = firstRankText(value);
    if (text !== null) return clip(text);
  }
  for (const value of values) {
    const text = nestedText(value);
    if (text !== null) return clip(text);
  }
  return "";
}
