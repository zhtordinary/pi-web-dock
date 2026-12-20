import { toTerminalKeyData, type TerminalKeyEventLike } from "./terminal-input";

export function keepPasteOutOfTextarea(textarea: HTMLTextAreaElement): () => void {
  const onPaste = (event: ClipboardEvent) => {
    if (event.clipboardData?.types.includes("text/plain")) event.preventDefault();
  };
  textarea.addEventListener("paste", onPaste);
  return () => textarea.removeEventListener("paste", onPaste);
}

export function canReadClipboard(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof navigator.clipboard?.readText === "function";
}

export function isTouchTerminalEnvironment(): boolean {
  return typeof window !== "undefined"
    && window.matchMedia("(pointer: coarse)").matches
    && !window.matchMedia("(pointer: fine)").matches;
}

const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (!graphemeSegmenter) return [...text];
  const segments: string[] = [];
  for (const part of graphemeSegmenter.segment(text)) segments.push(part.segment);
  return segments;
}

export function computeTerminalTextEdit(previous: string, next: string): {
  deletes: number;
  insert: string;
  data: string;
} {
  if (previous === next) return { deletes: 0, insert: "", data: "" };
  const prevGraphemes = splitGraphemes(previous);
  const nextGraphemes = splitGraphemes(next);
  let prefix = 0;
  const limit = Math.min(prevGraphemes.length, nextGraphemes.length);
  while (prefix < limit && prevGraphemes[prefix] === nextGraphemes[prefix]) prefix++;
  const deletes = prevGraphemes.length - prefix;
  const insert = nextGraphemes.slice(prefix).join("");
  return { deletes, insert, data: `${"\x7f".repeat(deletes)}${insert}` };
}

const APPLICATION_CURSOR_PREFIXES = {
  ArrowUp: "\x1bOA",
  ArrowDown: "\x1bOB",
  ArrowRight: "\x1bOC",
  ArrowLeft: "\x1bOD",
  Home: "\x1bOH",
  End: "\x1bOF",
} as const;

export function resolveTouchTerminalKeyData(
  event: TerminalKeyEventLike,
  options: { applicationCursorKeys: boolean; textareaEmpty: boolean },
): { data: string; reset: boolean } | null {
  if (event.metaKey) return null;
  if (event.key === "Backspace" && !event.ctrlKey) {
    if (!options.textareaEmpty && !event.altKey) return null;
    return { data: event.altKey ? "\x1b\x7f" : "\x7f", reset: false };
  }
  if (event.key === "Enter") {
    if (event.altKey) return { data: "\x1b\r", reset: true };
    return { data: event.shiftKey ? "\n" : "\r", reset: true };
  }
  if (!event.altKey && !event.ctrlKey && !event.shiftKey && options.applicationCursorKeys && Object.hasOwn(APPLICATION_CURSOR_PREFIXES, event.key)) {
    return { data: APPLICATION_CURSOR_PREFIXES[event.key as keyof typeof APPLICATION_CURSOR_PREFIXES], reset: true };
  }
  const data = toTerminalKeyData(event);
  return data ? { data, reset: true } : null;
}

export function hasSelectionInside(container: Node, selection: Pick<Selection, "isCollapsed" | "anchorNode" | "focusNode"> | null): boolean {
  if (!selection || selection.isCollapsed) return false;
  return Boolean(
    (selection.anchorNode && container.contains(selection.anchorNode))
    || (selection.focusNode && container.contains(selection.focusNode)),
  );
}

export interface TouchTerminalTextareaLike {
  value: string;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  blur?: () => void;
  focus?: (options?: FocusOptions) => void;
}

export interface TouchTerminalInputOptions {
  textarea: TouchTerminalTextareaLike;
  isEnabled: () => boolean;
  getApplicationCursorKeys: () => boolean;
  hasActiveModifier?: () => boolean;
  onData: (data: string) => void;
  onPasteText: (text: string) => void;
  onResetModifiers?: () => void;
}

export interface TouchTerminalInputKeyEvent extends TerminalKeyEventLike {
  keyCode?: number;
  isComposing?: boolean;
}

export interface TouchTerminalInputEvent {
  inputType?: string;
  data?: string | null;
  isComposing?: boolean;
}

export interface TouchTerminalClipboardEvent {
  clipboardData?: Pick<DataTransfer, "getData"> | null;
  preventDefault: () => void;
}

export function createTouchTerminalInput(options: TouchTerminalInputOptions) {
  const { textarea, isEnabled, getApplicationCursorKeys, hasActiveModifier, onData, onPasteText, onResetModifiers } = options;
  let syncedValue = "";
  let composing = false;
  let sentBackspaceOnKeyDown = false;
  let handledLineBreak = false;
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let lineBreakTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSyncTimer = () => {
    if (syncTimer !== null) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  };

  const clearLineBreakTimer = () => {
    if (lineBreakTimer !== null) {
      clearTimeout(lineBreakTimer);
      lineBreakTimer = null;
    }
  };

  const markHandledLineBreak = () => {
    clearLineBreakTimer();
    handledLineBreak = true;
    lineBreakTimer = setTimeout(() => {
      lineBreakTimer = null;
      handledLineBreak = false;
    }, 0);
  };

  const reset = (resetOptions?: { endComposition?: boolean }) => {
    clearSyncTimer();
    clearLineBreakTimer();
    const wasComposing = composing;
    composing = false;
    sentBackspaceOnKeyDown = false;
    handledLineBreak = false;
    syncedValue = "";
    if (textarea.value !== "") textarea.value = "";
    if (
      resetOptions?.endComposition
      && wasComposing
      && typeof document !== "undefined"
      && Object.is(document.activeElement, textarea)
    ) {
      textarea.blur?.();
      textarea.focus?.({ preventScroll: true });
    }
  };

  const sync = () => {
    clearSyncTimer();
    if (composing) return;
    const currentValue = textarea.value;
    if (!isEnabled()) {
      syncedValue = currentValue;
      return;
    }
    if (currentValue === syncedValue) return;
    const modifierActive = hasActiveModifier?.() ?? false;
    const { data } = computeTerminalTextEdit(syncedValue, currentValue);
    syncedValue = currentValue;
    if (data) onData(data);
    if (modifierActive) reset();
  };

  const emitLineBreak = (shiftKey = false, altKey = false) => {
    sync();
    if (isEnabled()) {
      if (altKey) onData("\x1b\r");
      else if (shiftKey) onData("\n");
      else onData("\r");
    }
    reset();
  };

  return {
    isComposing: () => composing,
    reset,
    sync,
    handleKeyDown(event: TouchTerminalInputKeyEvent): { handled: boolean; preventDefault: boolean } {
      sentBackspaceOnKeyDown = false;
      clearLineBreakTimer();
      handledLineBreak = false;
      if (event.isComposing || event.keyCode === 229) return { handled: false, preventDefault: false };
      if (composing) {
        if (event.key === "Enter" || event.key === "Escape" || event.key === "Tab" || event.key.startsWith("Arrow")) {
          composing = false;
          sync();
        } else {
          composing = false;
        }
      }
      const selectionStart = textarea.selectionStart ?? textarea.value.length;
      const selectionEnd = textarea.selectionEnd ?? textarea.value.length;
      const textareaEmpty = textarea.value.length === 0 || (selectionStart === 0 && selectionEnd === 0);
      const resolved = resolveTouchTerminalKeyData(event, {
        applicationCursorKeys: getApplicationCursorKeys(),
        textareaEmpty,
      });
      if (!resolved) return { handled: false, preventDefault: false };
      if (resolved.reset) {
        sync();
        if (isEnabled()) onData(resolved.data);
        reset();
        if (event.key === "Enter") markHandledLineBreak();
      } else {
        sentBackspaceOnKeyDown = true;
        if (isEnabled()) onData(resolved.data);
      }
      return { handled: true, preventDefault: true };
    },
    handleCompositionStart() {
      sync();
      composing = true;
    },
    handleCompositionUpdate() {
      composing = true;
    },
    handleCompositionEnd(event?: { data?: string | null }) {
      composing = false;
      clearSyncTimer();
      const committed = event?.data ?? "";
      if (committed && textarea.value.endsWith(committed)) {
        sync();
        return;
      }
      syncTimer = setTimeout(() => {
        syncTimer = null;
        if (!composing) sync();
      }, 0);
    },
    handleBeforeInput(event: TouchTerminalInputEvent): { preventDefault: boolean } {
      const inputType = event.inputType ?? "";
      if (inputType === "deleteContentBackward") {
        if (sentBackspaceOnKeyDown) {
          sentBackspaceOnKeyDown = false;
          return { preventDefault: false };
        }
        if (!composing && textarea.value.length === 0) {
          sentBackspaceOnKeyDown = true;
          if (isEnabled()) onData("\x7f");
        }
        return { preventDefault: false };
      }
      if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
        if (handledLineBreak) return { preventDefault: true };
        emitLineBreak(false, false);
        markHandledLineBreak();
        return { preventDefault: true };
      }
      return { preventDefault: false };
    },
    handleInput(event: TouchTerminalInputEvent) {
      sentBackspaceOnKeyDown = false;
      const inputType = event.inputType ?? "";
      if (inputType === "insertFromPaste") {
        clearLineBreakTimer();
        handledLineBreak = false;
        const { insert } = computeTerminalTextEdit(syncedValue, textarea.value);
        reset();
        if (insert && isEnabled()) {
          onResetModifiers?.();
          onPasteText(insert);
        }
        return;
      }
      if (inputType === "insertLineBreak" || inputType === "insertParagraph") {
        if (handledLineBreak) {
          clearLineBreakTimer();
          handledLineBreak = false;
          return;
        }
        if (textarea.value.endsWith("\n")) textarea.value = textarea.value.slice(0, -1);
        emitLineBreak(false, false);
        return;
      }
      clearLineBreakTimer();
      handledLineBreak = false;
      if (event.isComposing === true || (composing && inputType === "insertCompositionText")) return;
      if (event.isComposing === false) composing = false;
      sync();
    },
    handlePaste(event: TouchTerminalClipboardEvent): boolean {
      const text = event.clipboardData?.getData("text/plain") ?? "";
      if (!text) return false;
      event.preventDefault();
      onResetModifiers?.();
      reset();
      if (isEnabled()) onPasteText(text);
      return true;
    },
    handleBlur() {
      reset();
    },
    dispose() {
      clearSyncTimer();
      clearLineBreakTimer();
    },
  };
}

export function attachTouchTerminalController(options: {
  container: HTMLElement;
  textarea: HTMLTextAreaElement;
  isEnabled: () => boolean;
  getApplicationCursorKeys: () => boolean;
  hasActiveModifier?: () => boolean;
  onData: (data: string) => void;
  onPasteText: (text: string) => void;
  onResetModifiers?: () => void;
  onDeferOutputChange?: (deferred: boolean) => void;
}) {
  const { container, textarea, isEnabled, onDeferOutputChange } = options;
  const ownerDocument = container.ownerDocument;
  const ownerWindow = ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null);
  const input = createTouchTerminalInput(options);
  let lastPointerType = "touch";
  let downX = 0;
  let downY = 0;
  let hadSelectionAtDown = false;
  const activeTouchIds = new Set<number>();
  let deferred = false;

  const updateDeferred = () => {
    const next = activeTouchIds.size > 0 || hasSelectionInside(container, ownerDocument.getSelection());
    if (next === deferred) return;
    deferred = next;
    onDeferOutputChange?.(next);
  };

  const onPointerDown = (event: PointerEvent) => {
    lastPointerType = event.pointerType || "touch";
    if (lastPointerType === "mouse") return;
    downX = event.clientX;
    downY = event.clientY;
    hadSelectionAtDown = hasSelectionInside(container, ownerDocument.getSelection());
  };

  const onMouseDownCapture = (event: MouseEvent) => {
    if (lastPointerType === "mouse") return;
    // Keep xterm's desktop mouse-selection and mousedown.preventDefault() out of
    // iOS Safari's native long-press selection and tap-to-focus gestures.
    event.stopPropagation();
  };

  const onContextMenuCapture = (event: MouseEvent) => {
    if (lastPointerType === "mouse") return;
    // Keep xterm's rightClickHandler from calling textarea.select() and clearing
    // the active native text selection on touch long-press / callout gestures.
    event.stopPropagation();
  };

  const onTouchStart = (event: TouchEvent) => {
    for (const touch of event.changedTouches) activeTouchIds.add(touch.identifier);
    updateDeferred();
  };

  const onTouchEnd = (event: TouchEvent) => {
    for (const touch of event.changedTouches) activeTouchIds.delete(touch.identifier);
    updateDeferred();
  };

  const onTouchCancel = (event: TouchEvent) => {
    for (const touch of event.changedTouches) activeTouchIds.delete(touch.identifier);
    updateDeferred();
  };

  const onClick = (event: MouseEvent) => {
    if (lastPointerType === "mouse") return;
    const moved = Math.hypot(event.clientX - downX, event.clientY - downY) > 10;
    const hasSelectionNow = hasSelectionInside(container, ownerDocument.getSelection());
    if (moved || hadSelectionAtDown || hasSelectionNow || !isEnabled()) return;
    const keyboardOpen = ownerDocument.documentElement.dataset.keyboardOpen === "true";
    if (ownerDocument.activeElement === textarea && !keyboardOpen) textarea.blur();
    textarea.focus({ preventScroll: true });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    const result = input.handleKeyDown(event);
    if (result.preventDefault) event.preventDefault();
  };

  const onKeyPressOrUp = (event: KeyboardEvent) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
  };

  const onCompositionStart = (event: CompositionEvent) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    input.handleCompositionStart();
  };

  const onCompositionUpdate = (event: CompositionEvent) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    input.handleCompositionUpdate();
  };

  const onCompositionEnd = (event: CompositionEvent) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    input.handleCompositionEnd(event);
  };

  const onBeforeInput = (event: InputEvent) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    const result = input.handleBeforeInput(event);
    if (result.preventDefault) event.preventDefault();
  };

  const onInput = (event: Event) => {
    if (event.target !== textarea) return;
    event.stopPropagation();
    input.handleInput(event as InputEvent);
  };

  const onPaste = (event: ClipboardEvent) => {
    if (event.target !== textarea && !container.contains(event.target as Node | null)) return;
    event.stopPropagation();
    input.handlePaste(event);
  };

  const onBlur = (event: FocusEvent) => {
    if (event.target !== textarea) return;
    input.handleBlur();
  };

  const onSelectionChange = () => updateDeferred();
  const onVisibilityOrBlur = () => {
    activeTouchIds.clear();
    updateDeferred();
  };

  container.addEventListener("pointerdown", onPointerDown, true);
  container.addEventListener("mousedown", onMouseDownCapture, true);
  container.addEventListener("contextmenu", onContextMenuCapture, true);
  container.addEventListener("touchstart", onTouchStart, { capture: true, passive: true });
  container.addEventListener("touchend", onTouchEnd, { capture: true, passive: true });
  container.addEventListener("touchcancel", onTouchCancel, { capture: true, passive: true });
  container.addEventListener("click", onClick);
  container.addEventListener("keydown", onKeyDown, true);
  container.addEventListener("keypress", onKeyPressOrUp, true);
  container.addEventListener("keyup", onKeyPressOrUp, true);
  container.addEventListener("compositionstart", onCompositionStart, true);
  container.addEventListener("compositionupdate", onCompositionUpdate, true);
  container.addEventListener("compositionend", onCompositionEnd, true);
  container.addEventListener("beforeinput", onBeforeInput, true);
  container.addEventListener("input", onInput, true);
  container.addEventListener("paste", onPaste, true);
  container.addEventListener("blur", onBlur, true);
  ownerDocument.addEventListener("selectionchange", onSelectionChange);
  ownerWindow?.addEventListener("blur", onVisibilityOrBlur);
  ownerDocument.addEventListener("visibilitychange", onVisibilityOrBlur);

  return {
    reset: (resetOptions?: { endComposition?: boolean }) => input.reset(resetOptions),
    isSelectionDeferred: () => deferred,
    dispose() {
      input.dispose();
      container.removeEventListener("pointerdown", onPointerDown, true);
      container.removeEventListener("mousedown", onMouseDownCapture, true);
      container.removeEventListener("contextmenu", onContextMenuCapture, true);
      container.removeEventListener("touchstart", onTouchStart, { capture: true });
      container.removeEventListener("touchend", onTouchEnd, { capture: true });
      container.removeEventListener("touchcancel", onTouchCancel, { capture: true });
      container.removeEventListener("click", onClick);
      container.removeEventListener("keydown", onKeyDown, true);
      container.removeEventListener("keypress", onKeyPressOrUp, true);
      container.removeEventListener("keyup", onKeyPressOrUp, true);
      container.removeEventListener("compositionstart", onCompositionStart, true);
      container.removeEventListener("compositionupdate", onCompositionUpdate, true);
      container.removeEventListener("compositionend", onCompositionEnd, true);
      container.removeEventListener("beforeinput", onBeforeInput, true);
      container.removeEventListener("input", onInput, true);
      container.removeEventListener("paste", onPaste, true);
      container.removeEventListener("blur", onBlur, true);
      ownerDocument.removeEventListener("selectionchange", onSelectionChange);
      ownerWindow?.removeEventListener("blur", onVisibilityOrBlur);
      ownerDocument.removeEventListener("visibilitychange", onVisibilityOrBlur);
    },
  };
}
