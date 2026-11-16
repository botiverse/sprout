/**
 * "Follow the newest only while the end is in view": the timeline's scroll rule, without
 * the DOM. The view feeds it the scroller's metrics; it says where to scroll, if anywhere.
 */
export interface ScrollMetrics {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** Within `slack` px of the end counts as "at the end" (a growing block must not unstick it). */
export function atEnd(metrics: ScrollMetrics, slack = 64): boolean {
  return metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop <= slack;
}

export class StickToEnd {
  /** The reader is at the end: new content keeps it there. */
  stuck = true;
  /** Messages that arrived while the reader was scrolled up. */
  unseen = 0;
  private count = 0;

  /**
   * A scroll event. `byReader`: the reader's own hand is behind it (a wheel, a touch, a
   * key, the scrollbar held: the view knows). Only that leaves the end. A scroll event
   * also follows every move this class asked for and every clamp after the content shrank,
   * and it is read late: by then a block may have grown again and the view is "not at the
   * end" without the reader having done anything. That must not stop the following.
   */
  onScroll(metrics: ScrollMetrics, byReader: boolean): void {
    if (atEnd(metrics)) {
      this.stuck = true;
      this.unseen = 0;
    } else if (byReader) this.stuck = false;
  }

  /** The page itself took the reader somewhere else (a "jump to that message" link). */
  leave(): void {
    this.stuck = false;
  }

  /** The content changed (a message, more text, a block that grew). `messages`: how many
   *  there are now. Returns the scrollTop to go to, or null to stay where the reader is. */
  onContent(metrics: ScrollMetrics, messages: number): number | null {
    const added = Math.max(0, messages - this.count);
    this.count = messages;
    if (this.stuck) return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
    this.unseen += added;
    return null;
  }

  /** "Jump to latest", or the reader's own message was sent. */
  toEnd(metrics: ScrollMetrics): number {
    this.stuck = true;
    this.unseen = 0;
    return Math.max(0, metrics.scrollHeight - metrics.clientHeight);
  }
}
