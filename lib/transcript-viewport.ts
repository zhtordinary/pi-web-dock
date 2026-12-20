import { getLiveFollowAttached, getPromptAnchorSpacerHeight } from "./chat-lazy-load";

interface VisibleRow { entryId: string; offset: number }
/** Sole writer of the transcript scroll position, including layout and navigation. */
export class TranscriptViewport {
  follow = true;
  initialized = false;
  userScrolled = false;
  private previousScrollTop = 0;
  private anchor: VisibleRow | null = null;
  private openingAnchor: { element: HTMLElement; spacer: HTMLElement; offset: number } | null = null;
  get hasOpeningAnchor(): boolean { return this.openingAnchor !== null; }
  constructor(private container: () => HTMLElement | null, private changed: (follow: boolean) => void) {}
  setFollow(value: boolean): void {
    if (value) this.clearOpeningAnchor();
    this.follow = value; this.changed(value);
  }
  private clearOpeningAnchor(): void {
    if (this.openingAnchor) this.openingAnchor.spacer.style.height = "";
    this.openingAnchor = null;
  }
  private resizeOpeningAnchor(): void {
    const container = this.container(), anchor = this.openingAnchor;
    if (!container || !anchor || !anchor.element.isConnected || !anchor.spacer.isConnected) return;
    const top = container.getBoundingClientRect().top;
    const target = container.scrollTop + anchor.element.getBoundingClientRect().top - top - anchor.offset;
    const end = container.scrollTop + anchor.spacer.getBoundingClientRect().top - top;
    const height = getPromptAnchorSpacerHeight(target, end, container.clientHeight);
    const value = height ? `${height}px` : "";
    if (anchor.spacer.style.height !== value) anchor.spacer.style.height = value;
  }
  reset(): void {
    this.clearOpeningAnchor();
    const container = this.container();
    this.initialized = false;
    this.userScrolled = false;
    this.previousScrollTop = container?.scrollTop ?? 0;
    this.anchor = null;
    this.setFollow(true);
  }
  private measure(): VisibleRow | null {
    const container = this.container();
    if (!container) return null;
    const top = container.getBoundingClientRect().top;
    for (const row of container.querySelectorAll<HTMLElement>("[data-chat-message-row][data-entry-id]")) {
      if (row.getBoundingClientRect().bottom > top && row.dataset.entryId) return { entryId: row.dataset.entryId, offset: row.getBoundingClientRect().top - top };
    }
    return null;
  }
  onScroll = (): void => {
    const container = this.container();
    if (!container) return;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
    if (this.initialized && Math.abs(container.scrollTop - Math.min(this.previousScrollTop, maxScroll)) > 1) {
      this.userScrolled = true;
    }
    this.setFollow(getLiveFollowAttached(this.follow, this.previousScrollTop, container.scrollTop, container.clientHeight, container.scrollHeight));
    // A delayed programmatic scroll event can arrive after content reflows.
    if (container.scrollTop !== this.previousScrollTop) this.anchor = this.measure();
    this.previousScrollTop = container.scrollTop;
  };
  private write(top: number, behavior: ScrollBehavior = "auto"): void {
    const container = this.container();
    if (!container) return;
    container.scrollTo({ top: Math.max(0, top), behavior });
    this.previousScrollTop = container.scrollTop;
    this.anchor = this.measure();
  }
  scrollToBottom = (behavior: ScrollBehavior = "auto", follow = true): void => {
    const container = this.container();
    if (!container) return;
    this.initialized = true; this.setFollow(follow);
    this.write(container.scrollHeight, behavior);
  };
  scrollToEntry = (element: HTMLElement, offset = 16, follow = false, ensureTop = false): void => {
    const container = this.container();
    if (!container || !element.isConnected) return;
    this.clearOpeningAnchor();
    const spacer = ensureTop ? container.querySelector<HTMLElement>("[data-chat-opening-spacer]") : null;
    if (spacer) {
      this.openingAnchor = { element, spacer, offset };
      this.resizeOpeningAnchor();
    }
    this.initialized = true; this.setFollow(follow);
    this.write(container.scrollTop + element.getBoundingClientRect().top - container.getBoundingClientRect().top - offset);
  };
  commit(publish: () => void): void {
    const anchor = this.measure();
    publish();
    this.restore(anchor);
  }
  private restore(anchor: VisibleRow | null): void {
    const container = this.container();
    if (!container || !this.initialized) return;
    if (this.follow) this.write(container.scrollHeight);
    else if (anchor) {
      const row = [...container.querySelectorAll<HTMLElement>("[data-chat-message-row][data-entry-id]")].find(row => row.dataset.entryId === anchor.entryId);
      if (row) this.write(container.scrollTop + row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset);
    }
    this.anchor = this.measure();
  }
  resize = (): void => { this.resizeOpeningAnchor(); this.restore(this.anchor); };
}
