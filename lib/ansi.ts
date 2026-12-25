import type { CSSProperties } from "react";
import { eastAsianWidth } from "get-east-asian-width";

const ANSI_ESCAPE_RE = /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;
const ANSI_ESCAPE_AT_START_RE = /^\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/;
const ANSI_SGR_RE = /\x1B\[([0-9;]*)m/g;
export const TUI_CURSOR_MARKER = "\x1B_pi:c\x07";
const TUI_CURSOR_MARKER_RE = /\x1B_pi:c\x07/g;
const ANSI_SGR_MARK_RE = /\x1B\[[0-9;]*m/;

const ANSI_8_COLORS = [
  "#1f2937",
  "#dc2626",
  "#16a34a",
  "#d97706",
  "#2563eb",
  "#9333ea",
  "#0891b2",
  "#6b7280",
];

const ANSI_BRIGHT_COLORS = [
  "#9ca3af",
  "#ef4444",
  "#22c55e",
  "#f59e0b",
  "#3b82f6",
  "#a855f7",
  "#06b6d4",
  "#e5e7eb",
];

export interface AnsiSegment {
  text: string;
  style: CSSProperties;
}

export function stripAnsi(text: string): string {
  return text.replace(TUI_CURSOR_MARKER_RE, "").replace(ANSI_ESCAPE_RE, "");
}

/** A plain blank row may be trimmed; a painted blank row is visible padding. */
export function isBlankAnsiLine(text: string): boolean {
  return !ANSI_SGR_MARK_RE.test(text) && stripAnsi(text).trim() === "";
}

function visibleCharPositions(text: string): Array<{ start: number; end: number; char: string }> {
  const positions: Array<{ start: number; end: number; char: string }> = [];
  let i = 0;
  while (i < text.length) {
    if (text.charCodeAt(i) === 0x1b) {
      const match = text.slice(i).match(ANSI_ESCAPE_AT_START_RE);
      if (match) {
        i += match[0].length;
        continue;
      }
    }
    const codePoint = text.codePointAt(i);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    positions.push({ start: i, end: i + char.length, char });
    i += char.length;
  }
  return positions;
}

function removeVisibleCharAt(text: string, index: number): string {
  const positions = visibleCharPositions(text);
  const pos = positions[index];
  if (!pos) return text;
  return text.slice(0, pos.start) + text.slice(pos.end);
}

function insertVisibleMarker(text: string, index: number): string {
  const rawIndex = visibleCharPositions(text)[index]?.start ?? text.length;
  return text.slice(0, rawIndex) + TUI_CURSOR_MARKER + text.slice(rawIndex);
}

function firstVisibleChar(text: string): string | undefined {
  return visibleCharPositions(text)[0]?.char;
}

function lastNonSpaceVisibleCharIndex(text: string): number {
  const positions = visibleCharPositions(text);
  for (let i = positions.length - 1; i >= 0; i--) {
    if (positions[i].char.trim() !== "") return i;
  }
  return -1;
}

export function normalizeCustomPanelLines(lines: string[]): string[] {
  const horizontalFrameLine = /^[┌├└╭╰][─┬┴┼]+[┐┤┘╮╯]$/;
  const normalized: string[] = [];

  for (const rawLine of lines) {
    const markerIndex = rawLine.indexOf(TUI_CURSOR_MARKER);
    const lineWithoutCursor = rawLine.replace(TUI_CURSOR_MARKER_RE, "");
    const plain = stripAnsi(lineWithoutCursor).trimEnd();
    if (horizontalFrameLine.test(plain)) continue;

    let line = lineWithoutCursor;
    let cursorVisibleIndex = markerIndex >= 0
      ? visibleCharPositions(rawLine.slice(0, markerIndex)).length
      : null;
    const removeLineChar = (index: number) => {
      if (cursorVisibleIndex !== null && cursorVisibleIndex > index) cursorVisibleIndex -= 1;
      return removeVisibleCharAt(line, index);
    };
    const first = firstVisibleChar(line);
    if (first === "│" || first === "┃") {
      line = removeLineChar(0);
      if (firstVisibleChar(line) === " ") line = removeLineChar(0);
    }

    const rightBorderIndex = lastNonSpaceVisibleCharIndex(line);
    const rightBorder = rightBorderIndex >= 0 ? visibleCharPositions(line)[rightBorderIndex]?.char : undefined;
    if (rightBorder === "│" || rightBorder === "┃") {
      line = removeLineChar(rightBorderIndex);
    }

    while (true) {
      const positions = visibleCharPositions(line);
      const last = positions[positions.length - 1];
      if (!last || last.char.trim() !== "") break;
      if (cursorVisibleIndex !== null && cursorVisibleIndex > positions.length - 1) {
        cursorVisibleIndex = positions.length - 1;
      }
      line = removeLineChar(positions.length - 1);
    }

    normalized.push(cursorVisibleIndex === null ? line : insertVisibleMarker(line, cursorVisibleIndex));
  }

  while (normalized.length > 0 && !normalized[0].includes(TUI_CURSOR_MARKER) && isBlankAnsiLine(normalized[0])) normalized.shift();
  while (normalized.length > 0 && !normalized[normalized.length - 1].includes(TUI_CURSOR_MARKER) && isBlankAnsiLine(normalized[normalized.length - 1])) normalized.pop();
  return normalized.length ? normalized : lines;
}

export function ansi256Color(index: number): string | undefined {
  if (index >= 0 && index < 8) return ANSI_8_COLORS[index];
  if (index >= 8 && index < 16) return ANSI_BRIGHT_COLORS[index - 8];
  if (index >= 16 && index <= 231) {
    const n = index - 16;
    const r = Math.floor(n / 36);
    const g = Math.floor((n % 36) / 6);
    const b = n % 6;
    const scale = (v: number) => v === 0 ? 0 : 55 + v * 40;
    return `rgb(${scale(r)}, ${scale(g)}, ${scale(b)})`;
  }
  if (index >= 232 && index <= 255) {
    const gray = 8 + (index - 232) * 10;
    return `rgb(${gray}, ${gray}, ${gray})`;
  }
  return undefined;
}

function applyAnsiCodes(style: CSSProperties, codes: number[]): CSSProperties {
  const next: CSSProperties = { ...style };
  for (let i = 0; i < codes.length; i++) {
    const code = codes[i];
    if (code === 0) {
      for (const key of Object.keys(next) as Array<keyof CSSProperties>) delete next[key];
    } else if (code === 1) {
      next.fontWeight = 700;
    } else if (code === 2) {
      next.opacity = 0.65;
    } else if (code === 3) {
      next.fontStyle = "italic";
    } else if (code === 4) {
      next.textDecoration = "underline";
    } else if (code === 22) {
      delete next.fontWeight;
      delete next.opacity;
    } else if (code === 23) {
      delete next.fontStyle;
    } else if (code === 24) {
      delete next.textDecoration;
    } else if (code === 39) {
      delete next.color;
    } else if (code === 49) {
      delete next.backgroundColor;
    } else if (code >= 30 && code <= 37) {
      next.color = ANSI_8_COLORS[code - 30];
    } else if (code >= 90 && code <= 97) {
      next.color = ANSI_BRIGHT_COLORS[code - 90];
    } else if (code >= 40 && code <= 47) {
      next.backgroundColor = ANSI_8_COLORS[code - 40];
    } else if (code >= 100 && code <= 107) {
      next.backgroundColor = ANSI_BRIGHT_COLORS[code - 100];
    } else if ((code === 38 || code === 48) && codes[i + 1] === 2) {
      const [r, g, b] = [codes[i + 2], codes[i + 3], codes[i + 4]];
      if ([r, g, b].every((value) => typeof value === "number" && Number.isFinite(value))) {
        if (code === 38) next.color = `rgb(${r}, ${g}, ${b})`;
        else next.backgroundColor = `rgb(${r}, ${g}, ${b})`;
      }
      i += 4;
    } else if ((code === 38 || code === 48) && codes[i + 1] === 5) {
      const color = ansi256Color(codes[i + 2]);
      if (color) {
        if (code === 38) next.color = color;
        else next.backgroundColor = color;
      }
      i += 2;
    }
  }
  return next;
}

export function parseAnsiLine(line: string): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let style: CSSProperties = {};
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  ANSI_SGR_RE.lastIndex = 0;

  while ((match = ANSI_SGR_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: line.slice(lastIndex, match.index), style });
    }
    const codes = match[1]
      ? match[1].split(";").map((part) => Number(part || "0"))
      : [0];
    style = applyAnsiCodes(style, codes);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < line.length) {
    segments.push({ text: line.slice(lastIndex), style });
  }

  return segments;
}

let graphemeSegmenter: Intl.Segmenter | null | undefined;
function graphemes(text: string): Iterable<string> {
  if (graphemeSegmenter === undefined) {
    graphemeSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
  }
  if (!graphemeSegmenter) return Array.from(text);
  return Array.from(graphemeSegmenter.segment(text), ({ segment }) => segment);
}
const NON_ASCII_RE = /[^\x00-\x7E]/;
const LEADING_NON_PRINTING_RE = /^[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{M}]+/u;
const SYMBOL_RE = /^\p{S}/u;

export function graphemeCells(grapheme: string): number {
  if (grapheme.length === 1) {
    const code = grapheme.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) return 1;
  }
  const base = grapheme.replace(LEADING_NON_PRINTING_RE, "");
  const cp = base.codePointAt(0);
  if (cp === undefined) return 0;
  if (base.includes("\uFE0F") || base.includes("\u200D") || (cp >= 0x1f1e6 && cp <= 0x1f1ff)) return 2;
  return eastAsianWidth(cp);
}

export function terminalWidth(text: string): number {
  if (!NON_ASCII_RE.test(text)) return text.length;
  let columns = 0;
  for (const segment of graphemes(text)) columns += graphemeCells(segment);
  return columns;
}

function boxedCells(grapheme: string): number {
  const cells = graphemeCells(grapheme);
  if (cells === 2) return 2;
  if (cells !== 1 || !SYMBOL_RE.test(grapheme)) return 0;
  const cp = grapheme.codePointAt(0)!;
  return (cp >= 0x2190 && cp <= 0x21ff) || (cp >= 0x2500 && cp <= 0x259f) ? 0 : 1;
}

export function wrapTerminalCells(html: string): string {
  if (!NON_ASCII_RE.test(html)) return html;
  return html.split(/(<[^>]*>)/).map((part, index) => {
    if (index % 2 === 1 || !NON_ASCII_RE.test(part)) return part;
    let out = "";
    for (const segment of graphemes(part)) {
      const cells = NON_ASCII_RE.test(segment) ? boxedCells(segment) : 0;
      out += cells ? `<span class="ansi-cell-${cells}">${segment}</span>` : segment;
    }
    return out;
  }).join("");
}
