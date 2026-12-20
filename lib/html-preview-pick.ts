import { PICK_CANCEL, PICK_DONE, PICK_HELLO, PICK_READY, PICK_SET } from "./html-preview-pick-client";

export const HTML_PICK_ATTRIBUTE = "data-pi-l";

function lineAt(value: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (value[index] === "\n") line += 1;
  return line;
}

function tagEnd(value: string, start: number): number {
  let quote = "";
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") quote = character;
    else if (character === ">") return index;
  }
  return -1;
}

/** Add private source-line hints to start tags without exposing them to page scripts. */
export function tagHtmlSourceLines(html: string): string {
  const stack: Array<{ name: string; attributeOffset: number; line: number }> = [];
  const inserts = new Map<number, string>();
  const voidTags = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);
  for (let cursor = 0; cursor < html.length;) {
    const start = html.indexOf("<", cursor);
    if (start < 0) break;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      cursor = end < 0 ? html.length : end + 3;
      continue;
    }
    const end = tagEnd(html, start + 1);
    if (end < 0) break;
    const raw = html.slice(start + 1, end).trim();
    if (!raw || raw[0] === "!" || raw[0] === "?") { cursor = end + 1; continue; }
    const closing = raw[0] === "/";
    const nameMatch = /^\/?\s*([^\s/>]+)/.exec(raw);
    if (!nameMatch) { cursor = end + 1; continue; }
    const name = nameMatch[1].toLowerCase();
    if (closing) {
      const matching = [...stack].reverse().findIndex((entry) => entry.name === name);
      if (matching >= 0) {
        const index = stack.length - 1 - matching;
        const entry = stack[index];
        if (!inserts.has(entry.attributeOffset)) inserts.set(entry.attributeOffset, ` ${HTML_PICK_ATTRIBUTE}="${entry.line}-${lineAt(html, start)}"`);
        stack.splice(index, 1);
      }
    } else if (!raw.endsWith("/") && !voidTags.has(name)) {
      const attributeOffset = html.indexOf(name, start + 1) + name.length;
      stack.push({ name, attributeOffset, line: lineAt(html, start) });
    } else {
      const attributeOffset = html.indexOf(name, start + 1) + name.length;
      inserts.set(attributeOffset, ` ${HTML_PICK_ATTRIBUTE}="${lineAt(html, start)}"`);
    }
    cursor = end + 1;
  }
  const finalLine = lineAt(html, html.length);
  for (const entry of stack) if (!inserts.has(entry.attributeOffset)) inserts.set(entry.attributeOffset, ` ${HTML_PICK_ATTRIBUTE}="${entry.line}-${finalLine}"`);
  if (inserts.size === 0) return html;
  const output: string[] = [];
  let from = 0;
  for (const [offset, insert] of [...inserts.entries()].sort(([a], [b]) => a - b)) {
    output.push(html.slice(from, offset), insert);
    from = offset;
  }
  output.push(html.slice(from));
  return output.join("");
}

/** Script inserted into a sandboxed srcDoc; line data stays in a private WeakMap. */
export const HTML_PREVIEW_PICK_SCRIPT = `<script data-pi-web-polyfill="pick">(${function picker() {
  const ATTR = "data-pi-l";
  const lines = new WeakMap<Element, string>();
  const take = (element: Element) => {
    const value = element.getAttribute(ATTR);
    if (value === null) return;
    lines.set(element, value);
    element.removeAttribute(ATTR);
  };
  const sweep = (root: Node | null) => {
    if (!root || root.nodeType !== 1) return;
    const element = root as Element;
    take(element);
    element.querySelectorAll("[" + ATTR + "]").forEach(take);
  };
  sweep(document.documentElement);
  new MutationObserver((records) => records.forEach((record) => record.addedNodes.forEach((node) => sweep(node)))).observe(document, { childList: true, subtree: true });
  const source = (node: Node | null) => {
    while (node) {
      if (node.nodeType === 1 && lines.has(node as Element)) return { el: node as Element, lines: lines.get(node as Element) };
      node = node.parentNode || (node as ShadowRoot).host;
    }
    return null;
  };
  let on = false;
  addEventListener("message", (event) => {
    if (event.source !== parent || !event.data) return;
    if (event.data.type === "${PICK_HELLO}") parent.postMessage({ type: "${PICK_READY}" }, "*");
    if (event.data.type === "${PICK_SET}") on = event.data.on === true;
  }, true);
  addEventListener("click", (event) => {
    if (!on) return;
    event.stopImmediatePropagation(); event.preventDefault();
    const found = source(event.target as Node | null);
    parent.postMessage({ type: "${PICK_DONE}", lines: found?.lines ?? null, page: location.pathname, keep: event.shiftKey }, "*");
  }, true);
  addEventListener("keydown", (event) => {
    if (on && event.key === "Escape") { event.stopImmediatePropagation(); event.preventDefault(); parent.postMessage({ type: "${PICK_CANCEL}" }, "*"); }
  }, true);
}.toString()})();</script>`;

export function addHtmlPreviewPicker(content: string): string {
  return `${HTML_PREVIEW_PICK_SCRIPT}${content}`;
}
