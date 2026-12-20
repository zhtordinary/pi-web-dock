"use client";

import { stripAnsi } from "@/lib/ansi";
import type { ExtensionStatusItem, ExtensionWidgetItem } from "@/lib/types";
import { AnsiText } from "./AnsiText";
import { ExtensionWidgets, getVisibleExtensionWidgets } from "./ExtensionWidgets";

export function sanitizeExtensionStatusText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\t/g, " ").replace(/ +/g, " ").trim())
    .join("\n")
    .trim();
}

export function formatExtensionStatusLine(statuses: ExtensionStatusItem[]): string {
  return [...statuses]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map(({ text }) => sanitizeExtensionStatusText(text))
    .join(" ");
}

export function ExtensionHeader({ lines }: { lines: string[] | null }) {
  if (!lines || lines.every((line) => stripAnsi(line).trim() === "")) return null;
  return <pre className="extension-header"><AnsiText text={lines.join("\n")} cells /></pre>;
}

export function ExtensionStatusBar({
  statuses,
  widgets = [],
  footer = null,
  sessionId,
  remotePeer,
}: {
  statuses: ExtensionStatusItem[];
  widgets?: ExtensionWidgetItem[];
  footer?: string[] | null;
  sessionId?: string;
  remotePeer?: string;
}) {
  const visibleWidgets = getVisibleExtensionWidgets(widgets);
  const hasCustomFooter = footer !== null;
  const footerText = footer && !footer.every((line) => stripAnsi(line).trim() === "") ? footer.join("\n") : null;
  if (visibleWidgets.length === 0 && !footerText && (statuses.length === 0 || hasCustomFooter)) return null;

  const statusLine = formatExtensionStatusLine(statuses);
  const plainStatusLine = stripAnsi(statusLine);

  return (
    <div
      className={`extension-status-shelf${visibleWidgets.length > 0 ? " has-widgets" : ""}${statuses.length > 0 ? " has-status" : ""}${footerText ? " has-footer" : ""}`}
    >
      {visibleWidgets.length > 0 && <ExtensionWidgets widgets={visibleWidgets} sessionId={sessionId} remotePeer={remotePeer} />}
      {statuses.length > 0 && !hasCustomFooter && (
        <div role="status" className="extension-status-line" aria-label={plainStatusLine} title={plainStatusLine}>
          <span className="extension-status-text"><AnsiText text={statusLine} /></span>
        </div>
      )}
      {footerText && <pre className="extension-footer"><AnsiText text={footerText} cells /></pre>}
    </div>
  );
}
