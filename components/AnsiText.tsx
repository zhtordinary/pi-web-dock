"use client";

import { useMemo } from "react";
import { AnsiUp } from "ansi_up";
import { wrapTerminalCells } from "@/lib/ansi";

/**
 * Renders ANSI SGR escape sequences (as emitted by pi extension widgets such
 * as pi-lens / nano-context / rpiv-todo) as colored/styled HTML.
 *
 * Uses the battle-tested `ansi_up` library, which supports the full SGR
 * set (16/256/24-bit colors, bold/italic/underline/strikethrough, links,
 * reset codes) so any extension's widget output renders faithfully.
 * `ansi_up` escapes HTML entities by default, so widget text cannot inject
 * markup.
 *
 * OSC 8 hyperlinks open in a new tab, like the links in chat Markdown, so a
 * click never navigates the session away. `ansi_up` only emits http(s) links,
 * and with the rest escaped, `<a href="` can only come from it.
 */
export function AnsiText({ text, cells = false }: { text: string; cells?: boolean }) {
  const html = useMemo(() => {
    const rendered = new AnsiUp().ansi_to_html(text).replaceAll('<a href="', '<a target="_blank" rel="noopener noreferrer" href="');
    return cells ? wrapTerminalCells(rendered) : rendered;
  }, [cells, text]);
  return <span dangerouslySetInnerHTML={{ __html: html }} />;
}
