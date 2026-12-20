import { createHash } from "node:crypto";

/** Validation and encoding rules for safe in-place UTF-8 text editing. */
export type TextEditBlockReason = "size" | "encoding" | "lineEndings" | "access";
export type TextEditInfo =
  | { editable: true; sha256: string }
  | { editable: false; reason: TextEditBlockReason };
export const MAX_TEXT_EDIT_REQUEST_BYTES = 4 * 1024 * 1024;
const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function hasUtf8Bom(bytes: Uint8Array): boolean { return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf; }
function hasUtf16Bom(bytes: Uint8Array): boolean { return bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)); }
interface LineBreaks { crlf: number; lf: number; cr: number }
function countLineBreaks(bytes: Uint8Array): LineBreaks {
  const counts = { crlf: 0, lf: 0, cr: 0 };
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x0d) {
      if (bytes[i + 1] === 0x0a) { counts.crlf++; i++; } else counts.cr++;
    } else if (bytes[i] === 0x0a) counts.lf++;
  }
  return counts;
}

export function textEditBlock(bytes: Uint8Array): "encoding" | "lineEndings" | null {
  if (hasUtf16Bom(bytes)) return "encoding";
  const body = hasUtf8Bom(bytes) ? bytes.subarray(3) : bytes;
  try { new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { return "encoding"; }
  const breaks = countLineBreaks(body);
  if (breaks.cr > 0 || (breaks.crlf > 0 && breaks.lf > 0)) return "lineEndings";
  return null;
}

export function textEditInfo(bytes: Uint8Array): TextEditInfo {
  const reason = textEditBlock(bytes);
  return reason ? { editable: false, reason } : { editable: true, sha256: sha256Hex(bytes) };
}

export class TextEditError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function encodeEditedText(text: string, current: Uint8Array): Buffer {
  if (text.includes("\r")) throw new TextEditError(400, "Text must use LF line breaks");
  const block = textEditBlock(current);
  if (block) throw new TextEditError(409, "The file can no longer be edited here");
  const body = hasUtf8Bom(current) ? current.subarray(3) : current;
  const crlf = countLineBreaks(body).crlf > 0;
  const encoded = Buffer.from(crlf ? text.replace(/\n/g, "\r\n") : text, "utf8");
  return hasUtf8Bom(current) ? Buffer.concat([Buffer.from(UTF8_BOM), encoded]) : encoded;
}
