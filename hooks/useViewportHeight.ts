"use client";

import { useEffect } from "react";

interface ViewportHeightState {
  hasFocusedEditable: boolean;
  innerHeight: number;
  viewportHeight: number;
  viewportScale: number;
  /** The last known full visual viewport, before a keyboard resize. */
  layoutViewportHeight?: number;
}

/**
 * Smallest visual-viewport shrink that can only come from the on-screen
 * keyboard. Safari toolbar and safe-area changes stay well below this, so a
 * focused editor is not mistaken for an open keyboard while the page scrolls.
 */
export const KEYBOARD_MIN_HEIGHT_PX = 60;

/**
 * Page zoom shrinks the visual viewport to `innerHeight / scale` on its own.
 * Comparing the raw `innerHeight` reports a keyboard for every zoomed page and
 * makes iOS auto-zoom (or a user pinch) skip the resize, which leaves the
 * composer behind the real keyboard. Compare against the zoomed height, or the
 * last full viewport when the browser resizes innerHeight together with it.
 */
export function shouldUseVisualViewportHeight({
  hasFocusedEditable,
  innerHeight,
  viewportHeight,
  viewportScale,
  layoutViewportHeight,
}: ViewportHeightState): boolean {
  if (!hasFocusedEditable) return false;
  const scale = viewportScale > 0 ? viewportScale : 1;
  const referenceHeight = layoutViewportHeight && layoutViewportHeight > 0
    ? layoutViewportHeight
    : innerHeight / scale;
  return referenceHeight - viewportHeight > KEYBOARD_MIN_HEIGHT_PX;
}

function hasFocusedEditableElement(): boolean {
  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement) || !activeElement.isConnected) return false;

  return activeElement.isContentEditable
    || activeElement.tagName === "INPUT"
    || activeElement.tagName === "SELECT"
    || activeElement.tagName === "TEXTAREA";
}

// WebKit reports the shrunken visual viewport only once the keyboard animation
// finishes (bugs.webkit.org 265578), and an IME candidate bar can resize the
// keyboard without any visualViewport event at all. Re-read the geometry for a
// short while after every trigger so the layout lands on the value WebKit
// settles on instead of the mid-animation one.
const SETTLE_DELAYS_MS = [48, 120, 240, 420, 720];

/**
 * Keep the app height aligned with the visual viewport while a mobile keyboard
 * is open. iOS standalone PWAs can leave 100dvh at the layout viewport height,
 * which puts the composer behind the keyboard and may scroll the page itself.
 */
export function useViewportHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;

    const root = document.documentElement;
    let frameId: number | null = null;
    const settleTimers = new Set<number>();
    let settleChainRunning = false;
    const initialScale = viewport.scale > 0 ? viewport.scale : 1;
    // Some iOS modes resize innerHeight with the keyboard. Keep a pre-keyboard
    // reference so a changed innerHeight cannot make the keyboard look absent.
    let layoutViewportHeight = viewport.height;
    let layoutViewportScale = initialScale;

    const update = () => {
      frameId = null;
      const hasFocusedEditable = hasFocusedEditableElement();
      const scale = viewport.scale > 0 ? viewport.scale : 1;
      const currentViewportHeight = viewport.height;
      // Compare visual geometry with visual geometry; layout chrome and safe
      // areas can leave innerHeight larger even after the keyboard closes.
      if (!hasFocusedEditable) {
        layoutViewportHeight = currentViewportHeight;
      } else {
        layoutViewportHeight = Math.max(
          currentViewportHeight,
          layoutViewportHeight * layoutViewportScale / scale,
        );
      }
      layoutViewportScale = scale;
      const keyboardOpen = shouldUseVisualViewportHeight({
        hasFocusedEditable,
        innerHeight: window.innerHeight,
        viewportHeight: viewport.height,
        viewportScale: viewport.scale,
        layoutViewportHeight,
      });
      if (keyboardOpen) {
        root.style.setProperty("--app-viewport-height", `${viewport.height}px`);
        // CSS collapses secondary composer chrome while typing so the few
        // hundred pixels above the keyboard go to the conversation.
        root.dataset.keyboardOpen = "true";
      } else {
        root.style.removeProperty("--app-viewport-height");
        delete root.dataset.keyboardOpen;
      }

      const pageWasShifted = window.scrollX !== 0 || window.scrollY !== 0;
      if (pageWasShifted) {
        window.scrollTo(0, 0);
      }
      if (document.body && document.body.scrollTop !== 0) {
        document.body.scrollTop = 0;
      }
      if (root.scrollTop !== 0) {
        root.scrollTop = 0;
      }
    };

    // WebKit can dispatch the resize event before visualViewport.height has
    // settled, especially when an installed PWA dismisses the keyboard. Reading
    // it on the next animation frame prevents the keyboard-height CSS value
    // from remaining after the keyboard has closed.
    const scheduleFrame = () => {
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      frameId = window.requestAnimationFrame(update);
    };

    // One chain at a time: a keystroke arriving mid-chain must not restart it,
    // or continuous typing would keep pushing the last re-read into the future.
    const runSettleChain = () => {
      if (settleChainRunning) return;
      settleChainRunning = true;
      let index = 0;
      const step = () => {
        if (index >= SETTLE_DELAYS_MS.length) {
          settleChainRunning = false;
          return;
        }
        const delay = SETTLE_DELAYS_MS[index++];
        const timer = window.setTimeout(() => {
          settleTimers.delete(timer);
          update();
          step();
        }, delay);
        settleTimers.add(timer);
      };
      step();
    };

    const scheduleUpdate = () => {
      scheduleFrame();
      runSettleChain();
    };

    // IME candidate bars resize the keyboard without a visualViewport event.
    const onEditableActivity = () => {
      if (!hasFocusedEditableElement()) return;
      scheduleUpdate();
    };

    scheduleUpdate();
    viewport.addEventListener("resize", scheduleUpdate);
    viewport.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("resize", scheduleUpdate);
    window.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("pointerdown", scheduleUpdate);
    window.addEventListener("focusin", scheduleUpdate);
    window.addEventListener("focusout", scheduleUpdate);
    window.addEventListener("pageshow", scheduleUpdate);
    document.addEventListener("compositionstart", onEditableActivity, true);
    document.addEventListener("compositionupdate", onEditableActivity, true);
    document.addEventListener("compositionend", onEditableActivity, true);
    document.addEventListener("input", onEditableActivity, true);
    document.addEventListener("keyup", onEditableActivity, true);

    return () => {
      viewport.removeEventListener("resize", scheduleUpdate);
      viewport.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("pointerdown", scheduleUpdate);
      window.removeEventListener("focusin", scheduleUpdate);
      window.removeEventListener("focusout", scheduleUpdate);
      window.removeEventListener("pageshow", scheduleUpdate);
      document.removeEventListener("compositionstart", onEditableActivity, true);
      document.removeEventListener("compositionupdate", onEditableActivity, true);
      document.removeEventListener("compositionend", onEditableActivity, true);
      document.removeEventListener("input", onEditableActivity, true);
      document.removeEventListener("keyup", onEditableActivity, true);
      if (frameId !== null) window.cancelAnimationFrame(frameId);
      for (const timer of settleTimers) window.clearTimeout(timer);
      settleTimers.clear();
      root.style.removeProperty("--app-viewport-height");
      delete root.dataset.keyboardOpen;
    };
  }, []);
}
