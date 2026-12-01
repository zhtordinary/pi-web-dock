type SearchElement = HTMLElement & {
  scrollHeight?: number;
  clientHeight?: number;
};

function isDomRange(target: HTMLElement | Range): target is Range {
  return "startContainer" in target;
}

function isScrollable(element: SearchElement): boolean {
  const scrollHeight = element.scrollHeight ?? 0;
  const clientHeight = element.clientHeight ?? 0;
  if (scrollHeight <= clientHeight + 1) return false;
  const overflowY = typeof window === "undefined"
    ? element.style?.overflowY
    : window.getComputedStyle(element).overflowY;
  return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
}

function targetRect(target: HTMLElement | Range): DOMRect {
  if (isDomRange(target)) {
    const rects = target.getClientRects?.();
    if (rects && rects.length > 0) return rects[0];
  }
  return target.getBoundingClientRect();
}

function revealSearchTarget(target: HTMLElement | Range, container: SearchElement): void {
  const rect = targetRect(target);
  const containerRect = container.getBoundingClientRect();
  const padding = 8;
  const top = containerRect.top + padding;
  const bottom = containerRect.bottom - padding;
  if (rect.top < top) {
    container.scrollTop -= top - rect.top;
  } else if (rect.bottom > bottom) {
    container.scrollTop += rect.bottom - bottom;
  }
}

/** Reveal both the transcript row and any nested message scrollports. */
export function scrollSessionSearchTarget(
  target: HTMLElement | Range,
  transcript: HTMLElement,
  scrollToEntry: (element: HTMLElement, offset: number) => void,
): void {
  const anchorElement = isDomRange(target)
    ? (target.startContainer.nodeType === 1 ? target.startContainer as HTMLElement : target.startContainer.parentElement)
    : target;
  if (!anchorElement) return;

  // Open any collapsed <details> ancestors so the match is visible
  for (let current = anchorElement.parentElement; current && current !== transcript; current = current.parentElement) {
    if (current.tagName === "DETAILS" && !(current as HTMLDetailsElement).open) {
      (current as HTMLDetailsElement).open = true;
    }
  }

  const nestedScrollports: SearchElement[] = [];
  for (let current = anchorElement.parentElement as SearchElement | null; current && current !== transcript; current = current.parentElement as SearchElement | null) {
    if (isScrollable(current)) nestedScrollports.push(current);
  }

  // Reveal nested scrollports first so the match position within the transcript is settled
  for (const scrollport of nestedScrollports) revealSearchTarget(target, scrollport);

  const anchorRect = anchorElement.getBoundingClientRect();
  const rawRect = target === anchorElement ? anchorRect : targetRect(target);
  const rect = rawRect.width > 0 || rawRect.height > 0 ? rawRect : anchorRect;
  const dy = rect.top - anchorRect.top;
  const centerOffset = Math.max(16, (transcript.clientHeight - rect.height) / 2);
  scrollToEntry(anchorElement, centerOffset - dy);
}
