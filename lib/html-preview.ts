import { parse } from "parse5";

function escapeHtmlAttribute(value: string): string {
  return value.replace(/[&"'<>]/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      case "<": return "&lt;";
      default: return "&gt;";
    }
  });
}

/**
 * Give srcDoc HTML a project-aware base for local relative assets.
 *
 * srcDoc documents otherwise resolve relative URLs against about:srcdoc, so
 * scripts/styles/images next to a project HTML file disappear in Reader.
 * Keep the document sandboxed; only add a base URL for the static resource
 * proxy supplied by Reader.
 */
export function addHtmlPreviewBase(content: string, resourceBase: string): string {
  const baseTag = `<base href="${escapeHtmlAttribute(resourceBase)}">`;

  if (/<base\b/i.test(content)) return content;

  const head = /<head\b[^>]*>/i.exec(content);
  if (head && head.index !== undefined) {
    const insertAt = head.index + head[0].length;
    return `${content.slice(0, insertAt)}${baseTag}${content.slice(insertAt)}`;
  }

  const html = /<html\b[^>]*>/i.exec(content);
  if (html && html.index !== undefined) {
    const insertAt = html.index + html[0].length;
    return `${content.slice(0, insertAt)}<head>${baseTag}</head>${content.slice(insertAt)}`;
  }

  return `<head>${baseTag}</head>${content}`;
}

interface HeadNode {
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: HeadNode[];
}

function headerCharset(label: string): string {
  if (label.toLowerCase() === "x-user-defined") return "windows-1252";
  try {
    return new TextDecoder(label).encoding.startsWith("utf-16") ? "utf-8" : label;
  } catch {
    return label;
  }
}

/** Read the first HTML meta charset using parse5, not a regex over comments/scripts. */
function declaredCharset(head: string): string | null {
  const visit = (node: HeadNode): string | null => {
    if (node.tagName === "meta") {
      const attribute = (name: string) => node.attrs?.find((attr) => attr.name === name)?.value;
      const label = (attribute("charset")
        ?? (attribute("http-equiv")?.trim().toLowerCase() === "content-type"
          ? /charset\s*=\s*["']?\s*([^\s;"']+)/i.exec(attribute("content") ?? "")?.[1]
          : undefined))?.trim();
      if (label && /^[A-Za-z0-9._:-]+$/.test(label)) return headerCharset(label);
    }
    for (const child of node.childNodes ?? []) {
      const found = visit(child);
      if (found) return found;
    }
    return null;
  };
  // SAFETY: parse5 returns a document tree; this local shape contains only the fields visited above.
  return visit(parse(head) as unknown as HeadNode);
}

/** The response charset that matches the HTML document's BOM/meta/UTF-8 bytes. */
export function htmlPreviewCharset(bytes: Buffer): string | null {
  if ((bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    || (bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes[0] === 0xff && bytes[1] === 0xfe)) return null;
  const declared = declaredCharset(bytes.subarray(0, 1024).toString("latin1"));
  if (declared) return declared;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "utf-8";
  } catch {
    return null;
  }
}
