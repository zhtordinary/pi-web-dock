import { parse } from "parse5";
import { PICK_CANCEL, PICK_DONE, PICK_HELLO, PICK_READY, PICK_SET } from "./html-preview-pick-client.ts";

export const HTML_PICK_ATTRIBUTE = "data-pi-l";

function lineAt(value: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (value[index] === "\n") line += 1;
  return line;
}

/**
 * The line breaks an element that ends at `end` with no end tag of its own does
 * not count: those in the blanks, `</body>` and `</html>` before that place.
 */
function trailingLineBreaks(html: string, end: number): number {
  let from = end;
  for (;;) {
    while (from > 0 && /\s/.test(html[from - 1])) from--;
    if (html[from - 1] !== ">") break;
    const open = html.lastIndexOf("<", from - 1);
    if (open < 0 || !/^<\/(?:body|html)\s*>$/i.test(html.slice(open, from))) break;
    from = open;
  }
  return (html.slice(from, end).match(/\r\n?|\n/g) ?? []).length;
}

interface LocatedNode {
  tagName?: string;
  sourceCodeLocation?: {
    startLine: number;
    endLine: number;
    startTag?: { startOffset: number; endOffset: number; startLine: number };
    endTag?: { endOffset: number; endLine: number };
    endOffset: number;
  };
  childNodes?: LocatedNode[];
  content?: LocatedNode;
}

/** Add private source-line hints to start tags without a recursive walk. */
export function tagHtmlSourceLines(html: string): string {
  if (!html) return html;
  // SAFETY: parse5 returns a document tree with sourceCodeLocationInfo when requested; the local shape narrows only the fields read below.
  const document = parse(html, { sourceCodeLocationInfo: true }) as unknown as LocatedNode;
  const inserts = new Map<number, string>();
  // Tags left open nest one level each and all end at the same place, so an
  // iterative stack avoids recursion depth and visits every node once.
  const trailing = new Map<number, number>();
  const trailingAt = (end: number) => {
    let breaks = trailing.get(end);
    if (breaks === undefined) trailing.set(end, breaks = trailingLineBreaks(html, end));
    return breaks;
  };
  const stack: LocatedNode[] = [document];
  for (let node = stack.pop(); node; node = stack.pop()) {
    const location = node.sourceCodeLocation;
    if (node.tagName && location?.startTag) {
      const written = /^<[^\s/>]+/.exec(html.slice(location.startTag.startOffset, location.startTag.endOffset));
      const writtenName = written?.[0].slice(1).toLowerCase();
      // parse5 treats the legacy <image> alias as the void img element; keep
      // Reader's source-line contract when the written closing tag is present.
      const legacyImageClose = !location.endTag && writtenName === "image"
        ? html.slice(location.startTag.endOffset).search(/<\/image\s*>/i)
        : -1;
      const endLine = location.endTag
        ? location.endTag.endLine
        : legacyImageClose >= 0
          ? lineAt(html, location.startTag.endOffset + legacyImageClose)
          : Math.max(location.startTag.startLine, location.endLine - trailingAt(location.endOffset));
      const lines = endLine > location.startLine ? `${location.startLine}-${endLine}` : (legacyImageClose >= 0 ? `${location.startLine}-${endLine}` : String(location.startLine));
      const at = written ? location.startTag.startOffset + written[0].length : -1;
      if (at > 0 && !inserts.has(at)) inserts.set(at, ` ${HTML_PICK_ATTRIBUTE}="${lines}"`);
    }
    if (node.content) stack.push(node.content);
    const children = node.childNodes ?? [];
    for (let index = children.length - 1; index >= 0; index--) stack.push(children[index]);
  }
  if (inserts.size === 0) return html;
  const offsets = [...inserts.keys()].sort((a, b) => a - b);
  const parts: string[] = [];
  let from = 0;
  for (const offset of offsets) {
    parts.push(html.slice(from, offset), inserts.get(offset)!);
    from = offset;
  }
  parts.push(html.slice(from));
  return parts.join("");
}

/** Script inserted into a sandboxed srcDoc; line data stays in a private WeakMap. */
export const HTML_PREVIEW_PICK_SCRIPT = `<script data-pi-web-polyfill="pick">(${function picker(hello: string, ready: string, set: string, done: string, cancel: string) {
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
  const name = (element: Element | null) => {
    if (!element) return "";
    let text = element.localName;
    // Do not read el.id: a form field named "id" can shadow that property.
    const id = element.getAttribute("id");
    if (id) text += "#" + id;
    return text;
  };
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
    if (event.data.type === hello) parent.postMessage({ type: ready }, "*");
    if (event.data.type === set) on = event.data.on === true;
  }, true);
  addEventListener("click", (event) => {
    if (!on) return;
    event.stopImmediatePropagation(); event.preventDefault();
    const found = source(event.target as Node | null);
    parent.postMessage({ type: done, lines: found?.lines ?? null, element: name(found?.el ?? null), page: location.pathname, keep: event.shiftKey }, "*");
  }, true);
  addEventListener("keydown", (event) => {
    if (on && event.key === "Escape") { event.stopImmediatePropagation(); event.preventDefault(); parent.postMessage({ type: cancel }, "*"); }
  }, true);
}.toString()})(${JSON.stringify(PICK_HELLO)},${JSON.stringify(PICK_READY)},${JSON.stringify(PICK_SET)},${JSON.stringify(PICK_DONE)},${JSON.stringify(PICK_CANCEL)});</script>`;

export function addHtmlPreviewPicker(content: string): string {
  return `${HTML_PREVIEW_PICK_SCRIPT}${content}`;
}
