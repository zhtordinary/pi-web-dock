const FENCE = /^ {0,3}(`{3,}(?!.*`)|~{3,})/;
const LIST_ITEM_FENCE = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)]) {1,4})+)(`{3,}(?!.*`)|~{3,})/;
const LIST_ITEM = /^(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/;
const HTML_TAG = /<[A-Za-z!/?]/;
const INLINE_CODE = /`[^`]*`/g;
const DEFINITION = /^ {0,3}\[[^\]]+\]:/;

export function splitMarkdownBlocks(markdown: string): string[] {
  const lines = markdown.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: { marker: string; size: number; indent: number } | null = null;
  let inMath = false;
  let rawHtml = false;
  let afterBlank = false;
  for (const line of lines) {
    const blank = line.trim() === "";
    if (fence && !blank && !/^ *\t/.test(line) && line.search(/[^ ]/) < fence.indent) fence = null;
    if (afterBlank && !blank && !fence && !inMath && !rawHtml && current.length > 0
      && !/^[ \t]/.test(line) && !LIST_ITEM.test(line)) {
      blocks.push(current.join("\n") + "\n");
      current = [];
    }
    current.push(line);
    const listItemFence: RegExpMatchArray | null = fence ? null : line.match(LIST_ITEM_FENCE);
    const fenceLine = line.slice(listItemFence?.[1].length ?? fence?.indent ?? 0);
    const fenceMatch = fenceLine.match(FENCE);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      const size = fenceMatch[1].length;
      if (!fence) fence = { marker, size, indent: listItemFence?.[1].length ?? 0 };
      else if (marker === fence.marker && size >= fence.size && /^[ \t]*\r?$/.test(fenceLine.slice(fenceMatch[0].length))) fence = null;
    } else if (!fence) {
      if (DEFINITION.test(line)) return [markdown];
      const prose = line.replace(INLINE_CODE, "");
      if (HTML_TAG.test(prose)) rawHtml = true;
      if ((prose.match(/\$\$/g)?.length ?? 0) % 2 === 1) inMath = !inMath;
    }
    afterBlank = blank;
  }
  blocks.push(current.join("\n"));
  return blocks;
}

const FENCE_OPEN = /^(`{3,}|~{3,})[ \t]*([^`\s]*)[^`]*$/;
export function parseFenceBlock(block: string): { lang: string; code: string; closed: boolean } | null {
  if (block.includes("\r")) return null;
  const lines = block.split("\n");
  const open = lines[0].match(FENCE_OPEN);
  if (!open || /[\\&]/.test(open[2])) return null;
  const marker = open[1][0];
  const size = open[1].length;
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const fence = lines[i].match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
    if (fence && fence[1][0] === marker && fence[1].length >= size) { close = i; break; }
  }
  if (close !== -1 && lines.slice(close + 1).some((line) => line.trim() !== "")) return null;
  const lang = open[2].toLowerCase();
  if (lang === "math") return null;
  const closed = close !== -1;
  const end = closed ? close : lines.length > 1 && lines.at(-1) === "" ? lines.length - 1 : lines.length;
  return { lang, code: lines.slice(1, end).join("\n"), closed };
}
