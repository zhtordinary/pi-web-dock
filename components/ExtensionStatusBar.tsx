"use client";

import { stripAnsi } from "@/lib/ansi";
import { useEffect, useRef, useState } from "react";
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

function ExtensionFooter({ text, onResize, resizeRevision }: { text: string; onResize?: (columns: number) => void; resizeRevision?: number }) {
  const [element, setElement] = useState<HTMLPreElement | null>(null);
  const lastColumns = useRef<number | null>(null);
  useEffect(() => {
    if (!element || !onResize) return;
    const columns = () => Math.max(20, Math.min(400, Math.floor((element.clientWidth || element.parentElement?.clientWidth || 0) / 8)));
    const report = (force = false) => {
      const value = columns();
      if (force || value !== lastColumns.current) {
        lastColumns.current = value;
        onResize(value);
      }
    };
    if (typeof ResizeObserver === "undefined") {
      report(true);
      return;
    }
    const resize = new ResizeObserver(() => report());
    resize.observe(element);
    report(true);
    const onFocus = () => report(true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("resize", onFocus);
    return () => {
      resize.disconnect();
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("resize", onFocus);
    };
  }, [element, onResize, resizeRevision, text]);
  return <pre ref={setElement} className="extension-footer"><AnsiText text={text} cells /></pre>;
}

export function ExtensionStatusBar({
  statuses,
  widgets = [],
  footer = null,
  sessionId,
  remotePeer,
  onOpenSession,
  onFooterResize,
  footerResizeRevision,
}: {
  statuses: ExtensionStatusItem[];
  widgets?: ExtensionWidgetItem[];
  footer?: string[] | null;
  sessionId?: string;
  remotePeer?: string;
  onOpenSession?: (sessionId: string) => void;
  onFooterResize?: (columns: number) => void;
  footerResizeRevision?: number;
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
      {visibleWidgets.length > 0 && <ExtensionWidgets widgets={visibleWidgets} sessionId={sessionId} remotePeer={remotePeer} onOpenSession={onOpenSession} />}
      {statuses.length > 0 && !hasCustomFooter && (
        <div role="status" className="extension-status-line" aria-label={plainStatusLine} title={plainStatusLine}>
          <span className="extension-status-text"><AnsiText text={statusLine} /></span>
        </div>
      )}
      {footerText && <ExtensionFooter text={footerText} onResize={onFooterResize} resizeRevision={footerResizeRevision} />}
    </div>
  );
}
