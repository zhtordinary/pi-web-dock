import { useCallback, useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";

export const LONG_PRESS_DRAG_DELAY_MS = 500;
export const LONG_PRESS_DRAG_MOVE_THRESHOLD = 8;

type LongPressGesture = {
  pointerId: number;
  startX: number;
  startY: number;
  key: string;
  ready: boolean;
  timer: number;
};

/** Delay native HTML5 dragging until a touch has clearly become a long press. */
function getDragKey(target: EventTarget | null): string | null {
  if (!(target instanceof Element) || !target.closest("[data-slash-drag-origin]")) return null;
  return (target.closest("[data-slash-drag-key]") as HTMLElement | null)?.dataset.slashDragKey ?? null;
}

export function useLongPressDraggable({
  enabled,
  onReady,
}: {
  enabled: boolean;
  onReady: (key: string | null) => void;
}) {
  const gestureRef = useRef<LongPressGesture | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);

  const clearGesture = useCallback(() => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    window.clearTimeout(gesture.timer);
    gestureRef.current = null;
    if (gesture.ready) {
      suppressClickRef.current = true;
      if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = window.setTimeout(() => { suppressClickRef.current = false; suppressClickTimerRef.current = null; }, 500);
    }
    onReady(null);
  }, [onReady]);

  useEffect(() => () => {
    const gesture = gestureRef.current;
    if (gesture) window.clearTimeout(gesture.timer);
    if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
    gestureRef.current = null;
  }, []);

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    clearGesture();
    if (!enabled || event.pointerType !== "touch" || event.button !== 0 || !event.isPrimary) return;
    const key = getDragKey(event.target);
    if (!key) return;
    const gesture: LongPressGesture = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      key,
      ready: false,
      timer: 0,
    };
    gesture.timer = window.setTimeout(() => {
      if (gestureRef.current !== gesture) return;
      gesture.ready = true;
      onReady(gesture.key);
    }, LONG_PRESS_DRAG_DELAY_MS);
    gestureRef.current = gesture;
  }, [clearGesture, enabled, onReady]);

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.ready) return;
    if (Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY) >= LONG_PRESS_DRAG_MOVE_THRESHOLD) {
      clearGesture();
    }
  }, [clearGesture]);

  const onPointerUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (gestureRef.current?.pointerId === event.pointerId) clearGesture();
  }, [clearGesture]);

  const onPointerCancel = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (gestureRef.current?.pointerId === event.pointerId) clearGesture();
  }, [clearGesture]);

  const onClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return {
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onClickCapture },
    cancel: clearGesture,
  };
}
