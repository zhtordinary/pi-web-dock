"use client";

import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SyntaxHighlighterProps } from "react-syntax-highlighter";
import renderSyntaxNode from "react-syntax-highlighter/dist/esm/create-element";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-light";
import { vs } from "react-syntax-highlighter/dist/cjs/styles/prism";
import { vscDarkPlus } from "react-syntax-highlighter/dist/cjs/styles/prism";
import { useTheme } from "@/hooks/useTheme";
import { useI18n } from "@/hooks/useI18n";
import { usePrismLanguage } from "@/hooks/usePrismLanguages";
import { copyText } from "@/lib/clipboard";
import { takeHighlightBudget, waitForHighlight } from "@/lib/highlight-queue";

interface MermaidBlockProps {
  code: string;
  isStreaming?: boolean;
  defaultPreview?: boolean;
}

const ZOOM_STEP = 0.25;
const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3;

export function downloadMermaidSvg(svg: SVGElement): void {
  // Mermaid's HTML serialization can leave void tags such as <br> unclosed.
  const xml = new XMLSerializer().serializeToString(svg);
  downloadMermaidSvgText(xml);
}

function downloadMermaidSvgText(xml: string): void {
  const url = URL.createObjectURL(new Blob([xml], { type: "image/svg+xml;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "mermaid-diagram.svg";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

type RenderState =
  | { key: string; status: "loading" }
  | { key: string; status: "error" }
  | { key: string; status: "ready"; svg: string };

type MermaidApi = {
  initialize(config: { startOnLoad: boolean; securityLevel: "strict"; suppressErrorRendering: boolean; theme: "dark" | "default" }): void;
  parse(code: string, options: { suppressErrors: boolean }): Promise<unknown>;
  render(id: string, code: string): Promise<{ svg: string }>;
};

const MERMAID_SVG_CACHE_LIMIT = 64;
const mermaidSvgCache = new Map<string, string>();
const mermaidInFlight = new Map<string, Promise<string>>();
let mermaidRenderQueue: Promise<unknown> = Promise.resolve();

async function loadMermaid(): Promise<MermaidApi> {
  const { default: mermaid } = await import("mermaid");
  // SAFETY: Mermaid's documented default export has the initialize/parse/render surface used here.
  return mermaid as unknown as MermaidApi;
}

export function mermaidSvgCacheKey(isDark: boolean, code: string): string {
  return `${isDark ? "dark" : "light"}\n${code}`;
}

export function cacheMermaidSvg(key: string, svg: string): void {
  if (mermaidSvgCache.has(key)) mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, svg);
  while (mermaidSvgCache.size > MERMAID_SVG_CACHE_LIMIT) mermaidSvgCache.delete(mermaidSvgCache.keys().next().value!);
}

export function clearMermaidSvgCache(): void {
  mermaidSvgCache.clear();
  mermaidInFlight.clear();
  mermaidRenderQueue = Promise.resolve();
}

export function renderMermaidSvg(code: string, isDark: boolean, getMermaid: () => Promise<MermaidApi> = loadMermaid): Promise<string> {
  const key = mermaidSvgCacheKey(isDark, code);
  const cached = mermaidSvgCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const pending = mermaidInFlight.get(key);
  if (pending) return pending;
  const run = mermaidRenderQueue.then(async () => {
    const mermaid = await getMermaid();
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", suppressErrorRendering: true, theme: isDark ? "dark" : "default" });
    if (!await mermaid.parse(code, { suppressErrors: true })) throw new Error("Invalid Mermaid diagram");
    const id = typeof crypto !== "undefined" && "randomUUID" in crypto ? `mermaid-${crypto.randomUUID()}` : `mermaid-${Date.now()}`;
    const result = await mermaid.render(id, code);
    cacheMermaidSvg(key, result.svg);
    return result.svg;
  });
  mermaidRenderQueue = run.then(() => undefined, () => undefined);
  const tracked = run.finally(() => { if (mermaidInFlight.get(key) === tracked) mermaidInFlight.delete(key); });
  mermaidInFlight.set(key, tracked);
  return tracked;
}

export function MermaidBlock({ code, isStreaming, defaultPreview = false }: MermaidBlockProps) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const [showPreview, setShowPreview] = useState(defaultPreview);
  const [renderState, setRenderState] = useState<RenderState | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);
  const previewRef = useRef<HTMLButtonElement>(null);
  const currentKey = mermaidSvgCacheKey(isDark, code);
  const previewVisible = showPreview && !isStreaming;
  const cachedSvg = previewVisible ? mermaidSvgCache.get(currentKey) : undefined;

  useEffect(() => {
    if (!previewVisible) return;
    const hit = mermaidSvgCache.get(currentKey);
    if (hit !== undefined) {
      setRenderState({ key: currentKey, status: "ready", svg: hit });
      return;
    }
    let cancelled = false;
    setRenderState({ key: currentKey, status: "loading" });
    renderMermaidSvg(code, isDark).then(
      (svg) => { if (!cancelled) setRenderState({ key: currentKey, status: "ready", svg }); },
      () => { if (!cancelled) setRenderState({ key: currentKey, status: "error" }); },
    );
    return () => { cancelled = true; };
  }, [code, currentKey, isDark, previewVisible]);

  const previewButton = useMemo(() => (
    <button
      type="button"
      onClick={() => setShowPreview((v) => !v)}
      disabled={isStreaming}
      title={isStreaming ? t("i18n.previewAfterStreaming") : (previewVisible ? t("i18n.showMermaidSource") : t("i18n.previewMermaid"))}
      className={["markdown-code-action", previewVisible ? "is-active" : ""].filter(Boolean).join(" ")}
    >
      {previewVisible ? t("i18n.source") : t("i18n.preview")}
    </button>
  ), [isStreaming, previewVisible, t]);

  if (!previewVisible) {
    return <CodeBlock code={code} lang="mermaid" headerAction={previewButton} isStreaming={isStreaming} />;
  }

  const body = renderState?.key === currentKey && renderState.status === "error" ? (
      <div className="mermaid-block mermaid-block-error">{t("i18n.invalidMermaid")}</div>
    ) : renderState?.key !== currentKey || renderState.status !== "ready" ? (
      <div className="mermaid-block mermaid-block-loading" aria-label={t("i18n.renderingMermaid")} />
    ) : (
      <>
        {!zoomOpen && (
          <button
            ref={previewRef}
            type="button"
            className="mermaid-block mermaid-preview-button"
            title={t("i18n.openMermaidViewer")}
            aria-label={t("i18n.openMermaidViewer")}
            onClick={() => setZoomOpen(true)}
          >
            {/* Data-image rendering keeps Mermaid output out of the Reader DOM. */}
            <img src={svgDataUrl(renderState.svg)} alt={t("i18n.mermaidDiagram")} style={{ display: "block", maxWidth: "100%" }} />
          </button>
        )}
        {zoomOpen && <MermaidZoomDialog svg={renderState.svg} onClose={() => setZoomOpen(false)} />}
      </>
    );

  return (
    <div className="markdown-code-block" data-session-search-exclude="true">
      <div className="markdown-code-header" data-session-search-exclude="true">
        <span className="markdown-code-lang">mermaid</span>
        <div className="markdown-code-actions">
          {renderState?.key === currentKey && renderState.status === "ready" && (
            <button
              type="button"
              className="markdown-code-action"
              title={`${t("i18n.downloadFile")} (SVG)`}
              aria-label={`${t("i18n.downloadFile")} (SVG)`}
              onClick={() => {
                if (renderState?.key === currentKey && renderState.status === "ready") downloadMermaidSvgText(renderState.svg);
              }}
            >
              SVG
            </button>
          )}
          {previewButton}
        </div>
      </div>
      {body}
    </div>
  );
}

function MermaidZoomDialog({ svg, onClose }: { svg: string; onClose: () => void }) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();

    return () => {
      document.body.style.overflow = previousOverflow;
      if (dialog.open) dialog.close();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="mermaid-zoom-dialog"
      aria-label={t("i18n.mermaidViewer")}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className="mermaid-zoom-layout">
        <div className="mermaid-zoom-toolbar">
          <span className="mermaid-zoom-title">{t("i18n.mermaidDiagram")}</span>
          <div className="mermaid-zoom-actions">
            <div className="mermaid-zoom-stepper">
              <button
                type="button"
                onClick={() => setZoom((value) => Math.max(ZOOM_MIN, value - ZOOM_STEP))}
                disabled={zoom <= ZOOM_MIN}
                title={t("i18n.zoomOut")}
                aria-label={t("i18n.zoomOut")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 12h14" />
                </svg>
              </button>
              <span className="mermaid-zoom-value">{Math.round(zoom * 100)}%</span>
              <button
                type="button"
                onClick={() => setZoom((value) => Math.min(ZOOM_MAX, value + ZOOM_STEP))}
                disabled={zoom >= ZOOM_MAX}
                title={t("i18n.zoomIn")}
                aria-label={t("i18n.zoomIn")}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={() => setZoom(1)}
              title={t("i18n.fitToWidth")}
              aria-label={t("i18n.fitToWidth")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5" />
              </svg>
            </button>
            <button
              type="button"
              className="mermaid-zoom-icon-button"
              onClick={onClose}
              title={t("i18n.close")}
              aria-label={t("i18n.close")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>
        </div>
        <div
          className="mermaid-zoom-viewport"
          onClick={(event) => {
            if (event.target === event.currentTarget) onClose();
          }}
        >
          <div
            className="mermaid-zoom-canvas"
            style={{ width: `${zoom * 100}%` }}
          >
            <img src={svgDataUrl(svg)} alt={t("i18n.mermaidDiagram")} style={{ display: "block", width: "100%" }} />
          </div>
        </div>
      </div>
    </dialog>
  );
}

interface CodeBlockProps {
  code: string;
  lang: string;
  headerAction?: ReactNode;
  isStreaming?: boolean;
  wrapLines?: boolean;
}

type CodeLinesProps = Parameters<NonNullable<SyntaxHighlighterProps["renderer"]>>[0];

const FrozenCodeChunk = memo(function FrozenCodeChunk({ text }: { text: string }) {
  return <span>{text}</span>;
});

function StreamingCodeChunks({ code }: { code: string }) {
  const chunks: string[] = [];
  let start = 0, lines = 0;
  for (let end = code.indexOf("\n"); end !== -1; end = code.indexOf("\n", end + 1)) {
    if (++lines === 64) {
      chunks.push(code.slice(start, end + 1));
      start = end + 1;
      lines = 0;
    }
  }
  return <>{chunks.map((text, index) => <FrozenCodeChunk key={index} text={text} />)}<span>{code.slice(start)}</span></>;
}

function renderCodeLines({ rows, stylesheet, useInlineStyles }: CodeLinesProps) {
  return rows.map((row, index) => {
    const children = row.children ?? [];
    const number = children[0]?.properties?.className?.includes("react-syntax-highlighter-line-number") ? children[0] : null;
    const text = {
      ...row,
      properties: { ...row.properties, className: [...(row.properties?.className ?? []), "markdown-code-line-text"] },
      children: number ? children.slice(1) : children,
    };
    return (
      <span key={index} className="markdown-code-line">
        {number && <span className="markdown-code-line-number" data-line-number={index + 1} aria-hidden="true" style={number.properties?.style} />}
        {renderSyntaxNode({ node: text, stylesheet, useInlineStyles, key: "text" })}
      </span>
    );
  });
}

/**
 * Syntax-highlighted code block with copy button.
 * Used as the "source" view for mermaid blocks and for all non-mermaid code fences.
 *
 * Memoized: parent markdown re-renders (e.g. streaming updates elsewhere in
 * the message list) must not re-run Prism tokenization on unchanged code.
 * While the owning message is still streaming, the block renders as plain
 * monospace text — highlighting a growing block re-tokenizes all of it on
 * every chunk, which is the single most expensive part of streamed rendering.
 */
export const CodeBlock = memo(function CodeBlock({ code, lang, headerAction, isStreaming, wrapLines = true }: CodeBlockProps) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const languageReady = usePrismLanguage(lang);
  const [highlighted, setHighlighted] = useState(false);
  const gutterWidth = `${Math.max(2, String(isStreaming ? 0 : code.split("\n").length).length) + 1}em`;

  useEffect(() => {
    if (isStreaming || highlighted || !languageReady) return;
    if (takeHighlightBudget(code.length)) { setHighlighted(true); return; }
    return waitForHighlight(() => setHighlighted(true));
  }, [code.length, isStreaming, highlighted, languageReady]);

  const copy = () => {
    void copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  };

  return (
    <div className="markdown-code-block" data-session-search-exclude="true">
      <div className="markdown-code-header" data-session-search-exclude="true">
        <span className="markdown-code-lang">{lang || "text"}</span>
        <div className="markdown-code-actions">
          {headerAction}
          <button
            onClick={copy}
            className="markdown-code-action"
          >
            {copied ? t("i18n.copied") : t("i18n.copy")}
          </button>
        </div>
      </div>
      {isStreaming ? (
        <pre
          style={{
            margin: 0,
            padding: "11px 13px",
            fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.62,
            overflowX: wrapLines ? "hidden" : "auto",
            whiteSpace: wrapLines ? "pre-wrap" : "pre",
            overflowWrap: wrapLines ? "anywhere" : "normal",
            background: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))",
          }}
        >
          <code style={{ fontFamily: "var(--font-mono)" }}><StreamingCodeChunks code={code} /></code>
        </pre>
      ) : (
        <SyntaxHighlighter
          language={highlighted ? lang || "text" : "text"}
          style={isDark ? vscDarkPlus : vs}
          showLineNumbers
          wrapLines={wrapLines}
          renderer={wrapLines ? renderCodeLines : undefined}
          lineNumberStyle={{ color: "var(--text-dim)", fontStyle: "normal", ...(wrapLines ? { flexShrink: 0, width: gutterWidth, boxSizing: "border-box" } : {}) }}
          customStyle={{
            margin: 0,
            padding: "11px 13px",
            fontSize: "calc(12.5px + var(--chat-font-size-offset, 0px))",
            lineHeight: 1.62,
            // The light `vs` theme puts its own 1px #ddd border on <pre>; the
            // block's wrapper already draws the frame.
            border: "none",
            borderRadius: 0,
            overflowX: wrapLines ? "hidden" : "auto",
            background: "color-mix(in srgb, var(--bg) 92%, var(--bg-panel))",
          }}
          codeTagProps={{ style: { fontFamily: "var(--font-mono)", whiteSpace: wrapLines ? "pre-wrap" : "pre", overflowWrap: wrapLines ? "anywhere" : "normal" } }}
        >
          {code}
        </SyntaxHighlighter>
      )}
    </div>
  );
});
