"use client";

import { Component, useEffect, useRef, type ReactNode } from "react";
import { notifyEmbeddedModalState } from "@/lib/embedded-modal";
import { openStackedDialog } from "@/lib/stacked-dialog";

function LazyModalError({ kind, onClose, children }: { kind: "config" | "file-viewer"; onClose: () => void; children: ReactNode }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    notifyEmbeddedModalState(true, kind);
    const restoreFocus = openStackedDialog(document, dialogRef.current, () => closeRef.current());
    return () => {
      restoreFocus();
      notifyEmbeddedModalState(false, kind);
    };
  }, [kind]);
  return <div role="presentation" style={{ position: "fixed", inset: 0, zIndex: 10000, display: "grid", placeItems: "center", padding: 16, background: "rgba(0,0,0,0.38)" }}>
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Panel unavailable" tabIndex={-1} style={{ background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8 }}>
      {children}
    </div>
  </div>;
}

export class LazyPanelErrorBoundary extends Component<{
  children: ReactNode;
  onClose?: () => void;
  onRetry?: () => void;
  modalKind?: "config" | "file-viewer";
}, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true }; }
  componentDidCatch(error: unknown) { console.error("Lazy panel failed to load:", error); }
  render() {
    if (!this.state.failed) return this.props.children;
    const error = <div role="alert" style={{ display: "grid", gap: 8, minHeight: 72, placeItems: "center", padding: 16, color: "var(--text-muted)", fontSize: 12 }}>
      <span>Panel unavailable</span>
      <div style={{ display: "flex", gap: 6 }}>
        <button type="button" onClick={() => { this.props.onRetry?.(); this.setState({ failed: false }); }}>Retry</button>
        {this.props.onClose && <button type="button" onClick={this.props.onClose}>Close</button>}
      </div>
    </div>;
    return this.props.modalKind && this.props.onClose
      ? <LazyModalError kind={this.props.modalKind} onClose={this.props.onClose}>{error}</LazyModalError>
      : error;
  }
}
