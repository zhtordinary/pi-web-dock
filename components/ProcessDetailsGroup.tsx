import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

export function ProcessDetailsGroup({ messageCount, toolCallCount, children, t, initiallyExpanded = false, active = false, loading = false, loadError = null, onExpand }: {
  messageCount: number;
  toolCallCount: number;
  children: ReactNode;
  initiallyExpanded?: boolean;
  active?: boolean;
  loading?: boolean;
  loadError?: string | null;
  onExpand?: () => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const [manuallyExpanded, setExpanded] = useState(initiallyExpanded);
  const expanded = active || manuallyExpanded;
  const headerRef = useRef<HTMLDivElement | null>(null);
  const anchorAfterCollapseRef = useRef(false);
  useLayoutEffect(() => {
    const shouldAnchor = anchorAfterCollapseRef.current;
    anchorAfterCollapseRef.current = false;
    if (!shouldAnchor || expanded) return;
    const header = headerRef.current;
    const scrollContainer = header?.closest<HTMLElement>(".chat-transcript");
    if (!header || !scrollContainer) return;
    const paddingTop = Number.parseFloat(window.getComputedStyle(scrollContainer).paddingTop) || 0;
    const top = scrollContainer.getBoundingClientRect().top + scrollContainer.clientTop + paddingTop;
    scrollContainer.scrollTop += header.getBoundingClientRect().top - top;
  }, [expanded, active]);
  useEffect(() => {
    if (active && !loading && !loadError) onExpand?.();
  }, [active, loading, loadError, onExpand]);
  const parts = [t("chat.processDetails"), `${messageCount} ${t(messageCount === 1 ? "chat.message" : "chat.messages")}`];
  if (toolCallCount > 0) parts.push(`${toolCallCount} ${t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}`);

  return (
    <div data-process-details="" style={{ marginBottom: 14 }}>
      <div
        ref={headerRef}
        data-process-header=""
        style={expanded ? {
          position: "sticky",
          top: 0,
          zIndex: 2,
          padding: "5px 0",
          background: "var(--bg)",
        } : undefined}
      >
        <button
          type="button"
          aria-expanded={expanded}
          disabled={active}
          onClick={() => {
            if (expanded) anchorAfterCollapseRef.current = true;
            else onExpand?.();
            setExpanded(!expanded);
          }}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            width: "auto",
            minHeight: 24,
            padding: expanded ? "5px 9px" : "2px 0",
            border: expanded ? "1px solid color-mix(in srgb, var(--accent) 30%, var(--border))" : "none",
            borderRadius: expanded ? 7 : 0,
            background: expanded ? "var(--bg-panel)" : "transparent",
            boxShadow: expanded ? "0 1px 0 color-mix(in srgb, var(--border) 65%, transparent)" : "none",
            color: expanded ? "var(--accent)" : "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            fontWeight: expanded ? 650 : 400,
            textAlign: "left",
          }}
          title={expanded ? t("chat.collapseProcess") : t("chat.expandProcess")}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, alignSelf: "center", display: "block", transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
            <polyline points="4 3 8 6 4 9" />
          </svg>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {parts.join(" · ")}
          </span>
        </button>
      </div>
      {expanded && (
        <div data-session-search-exclude="true" style={{ marginTop: 8 }}>
          {loading && <div role="status" style={{ marginBottom: 8, color: "var(--text-muted)", fontSize: 12 }}>{t("chat.loadingProcessContent")}</div>}
          {!loading && loadError && (
            <div role="alert" style={{ marginBottom: 8, color: "var(--error)", fontSize: 12 }}>
              {loadError}{" "}
              <button type="button" onClick={onExpand} disabled={!onExpand} style={{ border: 0, background: "none", color: "inherit", textDecoration: "underline", cursor: "pointer" }}>
                {t("chat.retryProcessContent")}
              </button>
            </div>
          )}
          {children}
        </div>
      )}
    </div>
  );
}
