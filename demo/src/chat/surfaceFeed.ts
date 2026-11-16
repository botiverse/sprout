/**
 * How one agent message's interface gets its source, for one viewer. Pure logic over a
 * SourceStream handle (@genui/renderer-react); `sync(message)` is called with every new
 * copy of the message and is idempotent.
 *
 * The library has two ways in and the page shows both:
 *   - "stream": a stream handle the text is appended to as it arrives, finished only by
 *     the server's explicit end of the turn (preview frames, then the finished program);
 *   - "source": the complete source, set once (`source` prop: setSource + finishSource in
 *     one step, no preview frame).
 * Which one a message uses:
 *   - delivery "oneshot": nothing until the answer has finished, then "source";
 *   - delivery "stream", watched while it is written: "stream" (and it stays the stream
 *     this viewer saw, finished). While it is written the run has NO source revision: the
 *     server has published nothing yet, so the surface is a preview and sends nothing.
 *     When the turn ends the finished text is published under the message's revision
 *     (`stream.publish`): from then on the surface is bound to the host's number;
 *   - a finished message met later (a reload, a second viewer who joins): "source", from
 *     the stored source, with the message's `sourceRevision` (the host's: 1, or what later
 *     versions made it). The view passes that number to the surface unchanged;
 *   - a new version from the agent (sourceRevision > 1): "source". Same surface, same
 *     saved state: only the program changes;
 *   - stopped or failed before it finished: the unfinished text as a cancelled / failed
 *     stream, which the surface draws read-only and says so.
 */
import type { SourceRun, SourceStream } from "@genui/renderer-react";
import { FenceParser } from "../../../demo-server/src/fence";
import type { ChatAgentMessage } from "../../../demo-server/src/wire";

export type FeedInput =
  /** No interface to draw (yet): no block has opened, or a one-shot answer is still being written. */
  | { kind: "none" }
  | { kind: "stream"; stream: SourceStream }
  | { kind: "source"; source: string; sourceRevision: number };

const NONE: FeedInput = { kind: "none" };

export class SurfaceFeed {
  private stream: SourceStream | null = null;
  private run: SourceRun | null = null;
  private parser: FenceParser | null = null;
  /** Characters of the message's text given to the parser. */
  private fed = 0;
  private blocks = 0;
  private sourceLength = 0;
  private closed = false;
  private ended = false;
  private last: FeedInput = NONE;

  constructor(private readonly makeStream: () => SourceStream) {}

  private keep(next: FeedInput): FeedInput {
    const last = this.last;
    if (last.kind === next.kind && (next.kind === "none" || (next.kind === "stream" && last.kind === "stream" && last.stream === next.stream) || (next.kind === "source" && last.kind === "source" && last.source === next.source && last.sourceRevision === next.sourceRevision))) return last;
    this.last = next;
    return next;
  }

  /** The message is gone: a run that was not ended is cancelled, nothing more is appended. */
  dispose(): void {
    if (this.run && !this.ended) this.run.cancel("the message is no longer in the channel");
    this.ended = true;
  }

  /** What the message's surface is given now. The same object as last time when nothing changed. */
  sync(message: ChatAgentMessage): FeedInput {
    if (!message.surface) return this.keep(NONE);
    const whole = (): FeedInput => this.keep({ kind: "source", source: message.source!, sourceRevision: message.sourceRevision });
    if (message.delivery === "oneshot") return message.source === undefined ? this.keep(NONE) : whole();
    // A later version, or a finished message this viewer did not watch being written.
    if (message.source !== undefined && (message.sourceRevision > 1 || this.run === null)) return whole();

    if (!this.run) {
      this.stream = this.makeStream();
      this.run = this.stream.start();
      const run = this.run;
      this.parser = new FenceParser({
        open: () => void this.blocks++,
        // The first block is the interface; a later block is not mixed into it.
        source: (text) => {
          if (this.blocks !== 1) return;
          run.appendSource(text, this.sourceLength);
          this.sourceLength += text.length;
        },
        close: (complete) => {
          if (this.blocks === 1) this.closed = complete;
        },
      });
    }
    if (!this.ended) {
      if (message.text.length > this.fed) {
        const more = message.text.slice(this.fed);
        this.fed = message.text.length;
        this.parser!.push(more);
      }
      if (message.status === "done") {
        this.ended = true;
        this.parser!.end();
        // Only the server's end of the turn finishes a source, and only a block it closed.
        // Until here the run had no revision (the server had published nothing: a preview,
        // which sends nothing). Now the message has its source and the HOST's revision of
        // it: the finished text is published under that number, as a new run bound to it
        // (the surface runs the program anew at that revision; what was tried in the
        // preview is not carried over). The handle stays the one this viewer watched.
        if (this.closed && message.source !== undefined) {
          const check = { length: message.source.length };
          this.run.finishSource(check);
          if (message.sourceRevision > 0) this.stream!.publish(message.sourceRevision, check);
        }
        else if (this.blocks > 0) this.run.fail("the answer ended before its block was closed");
      } else if (message.status === "cancelled") {
        this.ended = true;
        this.run.cancel("stopped");
      } else if (message.status === "failed") {
        this.ended = true;
        this.run.fail(message.error ?? "the turn failed");
      }
    }
    return this.keep(this.blocks > 0 ? { kind: "stream", stream: this.stream! } : NONE);
  }
}

/**
 * The feeds of one viewer's messages, by message id. A feed lives exactly as long as its
 * message is in the authoritative log: a message that is no longer there loses its feed
 * (its unfinished run is cancelled), and when the log itself was replaced (`epoch`, see
 * chatStore) every feed goes, so an id that comes again (`a_1` after a server was started
 * on an empty data directory) starts from nothing.
 */
export class FeedRegistry {
  private readonly feeds = new Map<string, SurfaceFeed>();
  private readonly inputs = new Map<string, FeedInput>();
  private epoch = 0;
  constructor(private readonly makeStream: () => SourceStream) {}

  private drop(id: string): void {
    this.feeds.get(id)?.dispose();
    this.feeds.delete(id);
    this.inputs.delete(id);
  }

  /** Call with the log after every change, outside React's render. */
  sync(messages: readonly { kind: string; id: string }[], epoch = this.epoch): void {
    if (epoch !== this.epoch) {
      this.epoch = epoch;
      for (const id of [...this.feeds.keys()]) this.drop(id);
    } else if (this.feeds.size > 0) {
      const present = new Set(messages.map((m) => m.id));
      for (const id of [...this.feeds.keys()]) if (!present.has(id)) this.drop(id);
    }
    for (const message of messages) {
      if (message.kind !== "agent") continue;
      const agent = message as ChatAgentMessage;
      if (!agent.surface) continue;
      let feed = this.feeds.get(agent.id);
      if (!feed) this.feeds.set(agent.id, (feed = new SurfaceFeed(this.makeStream)));
      this.inputs.set(agent.id, feed.sync(agent));
    }
  }
  input(messageId: string): FeedInput {
    return this.inputs.get(messageId) ?? NONE;
  }
}
