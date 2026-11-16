/**
 * The generated interface inside an agent message: a SproutSurface in the host's frame,
 * as this viewer, and the "Details" disclosure under it (how it was delivered, its
 * session calls and timings, its diagnostics, its writes).
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Badge, Button, Skeleton } from "@botiverse/raft-ui";
import { RAFT_UI_CATALOG, RAFT_UI_RENDERERS } from "@genui/catalog-raft-ui";
import type { Diagnostic } from "@genui/protocol";
import { SproutSurface } from "@genui/renderer-react";
import type { ProblemState, SproutCallKind, SproutHostAdapters, SproutResultInfo, SproutTiming } from "@genui/renderer-react";
import type { FrameResult, Prepared } from "@genui/session";
import type { ChatAgentMessage } from "../../../demo-server/src/wire";
import { blockHoldWords } from "../durability";
import type { ServerHold } from "../durability";
import { createPaneHost } from "../hostAdapter";
import { PRIMITIVES } from "../primitives";
import type { ServerConnection } from "../serverClient";
import { TimingStats } from "../timing";
import { GestureBook, NO_NOTICE, dismissNotice, earlierText, noticeText, outcomeOfEvent, reduceNotice, trackAdapters } from "./blockNotice";
import type { NoticeState, Outcome } from "./blockNotice";
import { AlertIcon, ChevronIcon, CloseIcon, EditIcon } from "./icons";
import type { FeedInput } from "./surfaceFeed";
import { canChange } from "./target";

const COMPILER = { incremental: true, cells: false } as const;
const SOURCE_KINDS: readonly SproutCallKind[] = ["source", "append", "deferred", "finish"];
const ORDER: readonly SproutCallKind[] = ["source", "append", "deferred", "finish", "dispatch", "tick", "state", "result"];
const MAX_LINES = 40;
/** The tallest an interface may be in a message, px. What is beyond is cut by the frame
 *  (it has no scroller of its own), so this is generous: a long list must stay usable. */
const MAX_BLOCK_HEIGHT = 2400;
const ms = (value: number): string => value.toFixed(value < 10 ? 2 : 1);

/** Diagnostics that are part of an unfinished or stopped source, not news about the interface. */
const expected = (diagnostic: Diagnostic, status: string): boolean => diagnostic.incomplete === true || diagnostic.code === "SOURCE_ABANDONED" || status === "preview" || status === "empty";

/** Why a picture does not respond, in the page's words. The codes are in "Details". */
const INERT: Record<string, [drawn: string, nothing: string]> = {
  "source-cancelled": ["Stopped. This is an unfinished preview: it does not respond and saves nothing.", "Stopped before anything was drawn."],
  "source-error": ["The answer broke off. This is an unfinished preview: it does not respond and saves nothing.", "The answer broke off before anything was drawn."],
  "final-invalid": ["The finished interface could not be run. This is its last preview and it does not respond.", "The finished interface could not be run."],
  "frame-rejected": ["The last update could not be shown. This is the picture before it; it responds again with the next update.", "The interface could not be shown."],
  "source-replaced": ["A new version is being drawn. This is the previous one and it does not respond for the moment.", "A new version is being drawn."],
  "stale-preview": ["Still being written. This is an earlier preview and it does not respond yet.", "Still being written."],
  disposed: ["This interface is closed.", "This interface is closed."],
};
function problemsText(problems: readonly Diagnostic[], state: ProblemState): ReactNode {
  const words = state.inertReason ? INERT[state.inertReason]?.[state.hasTree ? 0 : 1] : null;
  const codes = [...new Set(problems.filter((p) => p.code !== "SOURCE_ABANDONED").map((p) => p.code))];
  if (!words && codes.length === 0) return <span />;
  return (
    <div data-sprout-problems="" role="status" className="chat-problems">
      {words ? <div>{words}</div> : null}
      {codes.length ? <div>{words ? "" : "This interface has a problem. "}See Details ({codes.join(", ")}).</div> : null}
    </div>
  );
}

export interface ChatBlockProps {
  engine: Prepared | null;
  message: ChatAgentMessage;
  input: FeedInput;
  connection: ServerConnection;
  viewerId: string;
  /** The page's adapters that are not this block's own (resources, links). */
  host: SproutHostAdapters;
  /** Older blocks are not kept running by themselves (the page's budget of guest instances). */
  autoLive: boolean;
  /** "Change this interface": the next message is to be about this one. Absent: not offered. */
  onChange?: ((messageId: string) => void) | undefined;
  /** The server is up but takes no changes (durability.ts): the block says that its writes wait. */
  hold?: ServerHold | null | undefined;
}

interface Info {
  status: string;
  nodes: number;
  frames: number;
  epoch: number;
}

/**
 * The frame's height follows its content with a short transition while the interface is
 * being built, so a preview that gains a row slides open instead of jumping (and the
 * timeline's follow-the-end has a moving target it can keep up with). The content is
 * measured (ResizeObserver) and the wrapper is given that height; once built, the
 * wrapper has no height of its own any more.
 */
function GrowBox({ animate, children, attach }: { animate: boolean; children: ReactNode; attach?: ((element: HTMLElement | null) => void) | undefined }) {
  const outer = useRef<HTMLDivElement | null>(null);
  const inner = useRef<HTMLDivElement | null>(null);
  const setInner = useCallback((element: HTMLDivElement | null) => {
    inner.current = element;
    attach?.(element);
  }, [attach]);
  useLayoutEffect(() => {
    const box = outer.current;
    const content = inner.current;
    if (!box || !content) return;
    if (!animate || typeof ResizeObserver === "undefined") {
      // Let the last transition end where the content is, then let go.
      const release = setTimeout(() => void (box.style.height = ""), 220);
      return () => clearTimeout(release);
    }
    const fit = () => void (box.style.height = `${content.offsetHeight}px`);
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(content);
    return () => observer.disconnect();
  }, [animate]);
  return (
    <div ref={outer} className="chat-grow" data-animate={animate ? "" : undefined}>
      <div ref={setInner}>{children}</div>
    </div>
  );
}

function Placeholder({ children }: { children: ReactNode }) {
  return (
    <div className="chat-block-wait" data-testid="block-wait" role="status">
      <Skeleton variant="line" className="h-3 w-2/5" />
      <Skeleton variant="block" className="h-16 w-full" />
      <span className="text-footnote text-foreground-muted">{children}</span>
    </div>
  );
}

export const ChatBlock = memo(function ChatBlock({ engine, message, input, connection, viewerId, host, autoLive, onChange, hold }: ChatBlockProps) {
  const identity = message.surface!;
  const [opened, setOpened] = useState(false);
  const live = autoLive || opened;
  if (!engine) return <Placeholder>Starting the engine…</Placeholder>;
  if (input.kind === "none") return <Placeholder>Drawing the interface…</Placeholder>;
  if (!live) {
    return (
      <div className="chat-block-paused" data-testid="block-paused">
        <span>This interface is resting to keep the page light. Its saved state is on the server.</span>
        <button type="button" className="chat-link" onClick={() => setOpened(true)}>Open it</button>
      </div>
    );
  }
  return <LiveBlock key={`${identity.surfaceId}:${identity.surfaceGeneration}`} engine={engine} message={message} input={input} connection={connection} viewerId={viewerId} host={host} onChange={onChange} hold={hold} />;
});

function LiveBlock({ engine, message, input, connection, viewerId, host, onChange, hold }: Omit<ChatBlockProps, "autoLive" | "engine"> & { engine: Prepared }) {
  const identity = message.surface!;
  const lines = useRef<string[]>([]);
  const dirty = useRef(false);
  // One coordinator per mounted surface (hostAdapter.ts); read once, at mount.
  // What the person is told on the block when something they did in it was refused
  // (blockNotice.ts). Held in a ref and drawn only when the notice itself changes: the
  // outcomes arrive inside the surface's own calls, and almost all of them are successes.
  const noticeState = useRef<NoticeState>(NO_NOTICE);
  const [notice, setNotice] = useState(NO_NOTICE.notice);
  const [earlier, setEarlier] = useState(NO_NOTICE.earlier);
  const noticed = useCallback((next: NoticeState) => {
    const held = noticeState.current;
    noticeState.current = next;
    if (next.notice !== held.notice) setNotice(next.notice);
    if (next.earlier !== held.earlier) setEarlier(next.earlier);
  }, []);
  // Which requests are one gesture is read from the surface's results (onResult below).
  const [book] = useState(() => new GestureBook());
  // The message as it is now, for what is decided when a request is made or answered.
  const messageRef = useRef(message);
  messageRef.current = message;
  /** The source revision the message had when each unanswered request was made (it is in flight from then on). */
  const madeAt = useRef(new Map<string, number>());
  // The requests of this block that have no receipt yet, and whether each was made before or
  // while the page knew that the server takes no changes. Drawn only while there is a hold
  // (or when one of them is answered after one), so ordinary writes add no renders.
  const holdRef = useRef<ServerHold | null>(hold ?? null);
  holdRef.current = hold ?? null;
  const unanswered = useRef(new Map<string, "before" | "during">());
  const heldOnce = useRef(false);
  if (hold) heldOnce.current = true;
  const [, setWaited] = useState(0);
  const [waiting] = useState(() => ({
    started(request: string) {
      if (!madeAt.current.has(request)) madeAt.current.set(request, messageRef.current.sourceRevision);
      // A request that comes again under its id (a retry) is the request it was.
      if (!unanswered.current.has(request)) unanswered.current.set(request, holdRef.current ? "during" : "before");
      if (holdRef.current) setWaited((n) => n + 1);
    },
    answered(request: string) {
      if (unanswered.current.delete(request) && heldOnce.current) setWaited((n) => n + 1);
    },
  }));
  // One bridge per mounted surface (hostAdapter.ts: the library's shared bridge over this page's connection); made once, at mount.
  const [pane] = useState(() => (connection.token ? createPaneHost({ connection, identity, viewerId, latency: () => 0, log: (entry) => {
    lines.current.push(entry.what);
    if (lines.current.length > MAX_LINES) lines.current.splice(0, lines.current.length - MAX_LINES);
    dirty.current = true;
  }, onOutcome: (event) => queueMicrotask(() => {
    // How the bridge says a request of the person ended: a result and a code, never words.
    // Taken after the surface has had the receipt (the bridge says it just before it hands the
    // receipt on): what the session withdraws BECAUSE of that receipt is of later clicks and
    // is said first, the answered request then stands beside it as the earlier one.
    const outcome = outcomeOfEvent(event, book);
    if (!outcome) return;
    const made = outcome.request === undefined ? undefined : madeAt.current.get(outcome.request);
    if (outcome.request !== undefined && outcome.result !== "uncertain") madeAt.current.delete(outcome.request);
    // STALE_EVENT says "your source revision is not the present one". That is "replaced
    // while you were using it" only when a new version reached this page since the request
    // was made; when none did, the page does not know why, and says only that it cannot save.
    const replaced = made !== undefined && messageRef.current.sourceRevision !== made;
    noticed(reduceNotice(noticeState.current, outcome.code === "STALE_EVENT" && !replaced ? { ...outcome, code: "STALE_EVENT_NOT_REPLACED" } : outcome));
  }) }) : null));
  useEffect(() => () => pane?.dispose(), [pane]);
  // The bridge's adapters, with a note of which requests are unanswered (for a server that takes no changes).
  const fullHost = useMemo(() => (pane ? { ...host, ...trackAdapters(pane.adapters, waiting) } : host), [host, pane, waiting]);
  // An unconfirmed write is asked again by the surface itself (its own retry); kept to do so when the server is back.
  const retryWrite = useRef<(() => void) | null>(null);
  const wasHeld = useRef(false);
  useEffect(() => {
    // The server is back (durability.ts: confirmed ready after a hello): what was left without
    // an answer is asked again, each as the SAME request. Nothing is asked while it holds.
    if (hold) return void (wasHeld.current = true);
    if (!wasHeld.current) return;
    wasHeld.current = false;
    retryWrite.current?.();
    pane?.retryAction();
  }, [hold, pane]);

  // Diagnostics and timings arrive inside the surface's synchronous calls: collected in
  // refs and drawn on a timer, so the readout adds no renders to the path it measures.
  const stats = useRef<TimingStats | null>(null);
  stats.current ??= new TimingStats();
  const diagnostics = useRef<{ n: number; kind: string; diagnostic: Diagnostic; expected: boolean }[]>([]);
  const counter = useRef(0);
  const info = useRef<Info>({ status: "empty", nodes: 0, frames: 0, epoch: 0 });
  /** What the surface last said about whose source revision it runs under (for "Details"). */
  const space = useRef<SproutResultInfo>({ revisionSpace: "preview", sourceRevision: null });
  const [, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => {
      if (!dirty.current) return;
      dirty.current = false;
      setTick((n) => n + 1);
    }, 250);
    return () => clearInterval(id);
  }, []);
  const onDiagnostics = useCallback((found: readonly Diagnostic[], context: { kind: string }) => {
    for (const diagnostic of found) diagnostics.current.push({ n: ++counter.current, kind: context.kind, diagnostic, expected: expected(diagnostic, info.current.status) });
    if (diagnostics.current.length > MAX_LINES) diagnostics.current.splice(0, diagnostics.current.length - MAX_LINES);
    dirty.current = true;
  }, []);
  const onTiming = useCallback((timing: SproutTiming) => {
    stats.current!.add(timing);
    dirty.current = true;
  }, []);
  const onResult = useCallback((result: FrameResult, kind: SproutCallKind, resultInfo: SproutResultInfo) => {
    // Before the surface executes them: the effects of one result are one gesture.
    book.note(result.effects);
    // The session holds a second write back until the first is answered (one is out per
    // surface), and it may WITHDRAW such a held change: they never became requests, so no
    // receipt will ever speak of them. The result names them with the session's own reason
    // (`droppedOperations[].reason`), and the block says them by that reason and by nothing
    // else (no text is read, nothing is inferred from the call they come back in).
    // An entry that WAS handed to the bridge is still in flight: whether it was saved is
    // said only by its own request's answer, so it gets no line here. The others of one
    // result are one thing that happened: one notice (the first entry's click stands for them).
    const held = (result.droppedOperations ?? []).filter((dropped) => !madeAt.current.has(`w:${dropped.operationId}`));
    if (held.length > 0) {
      const gesture = book.of("write", held[0]!.operationId);
      for (const dropped of held) noticed(reduceNotice(noticeState.current, { kind: "write", result: "withdrawn", reason: dropped.reason, gesture, request: `w:${dropped.operationId}` }));
    }
    // With whose numbers the result's source revision is (the host's, or none): the bridge sends under the host's only.
    pane?.onResult(result, kind, resultInfo);
    space.current = resultInfo;
    info.current.status = result.status;
    if (result.frame) {
      info.current.nodes = result.frame.stats.nodes;
      info.current.frames++;
      info.current.epoch = result.frame.envelope.runtimeEpoch;
    }
    dirty.current = true;
  }, [pane, book]);

  const rows = stats.current.rows().sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  const sourceFrames = rows.filter((row) => SOURCE_KINDS.includes(row.kind)).reduce((sum, row) => sum + row.frames, 0);
  const how = message.delivery === "oneshot" ? "one-shot" : "streamed";
  // The source is still arriving: the frame says so until the server's end of the turn.
  const building = input.kind === "stream" && message.status === "running";
  const fromSaved = input.kind === "source" && message.delivery === "stream";
  // The tag beside "Details" is for what a reader should know about; an unfinished source's
  // own complaints while it streams are listed inside, not flagged.
  const codes = [...new Set(diagnostics.current.filter((entry) => !entry.expected).map((entry) => entry.diagnostic.code))];
  const kinds = [...unanswered.current.values()];
  const holdLine = blockHoldWords(hold ?? null, { before: kinds.filter((kind) => kind === "before").length, during: kinds.filter((kind) => kind === "during").length });
  const label = (
    <span className="chat-frame-label">
      <span>Interface generated by Sprout agent</span>
      {message.sourceRevision > 1 ? <span data-testid="block-version">version {message.sourceRevision}</span> : null}
      {building ? <span className="chat-building" data-testid="block-building" role="status">building interface…</span> : null}
    </span>
  );
  return (
    <div className="chat-block" data-testid="block" data-surface={identity.surfaceId} data-input={input.kind} data-status={info.current.status} data-building={building ? "" : undefined}>
      {/* Real input events inside this element are the gestures an action needs (hostAdapter.ts). */}
      <GrowBox animate={building} attach={pane ? pane.attach : undefined}>
        <SproutSurface
          engine={engine}
          surfaceId={identity.surfaceId}
          surfaceGeneration={identity.surfaceGeneration}
          catalog={RAFT_UI_CATALOG}
          components={RAFT_UI_RENDERERS}
          profile="portable/1"
          primitivesVersion={PRIMITIVES}
          compiler={COMPILER}
          source={input.kind === "source" ? input.source : undefined}
          // The HOST's revision of that source: the message's, as the feed took it with the
          // source. Passed unchanged; the surface sends under it and under nothing else. A
          // message without a published source has none: the surface is then a preview. (A
          // stream's runs carry their own: none while the answer is written, the message's
          // when the turn has ended; surfaceFeed.ts.)
          sourceRevision={input.kind === "source" && input.sourceRevision > 0 ? input.sourceRevision : undefined}
          stream={input.kind === "stream" ? input.stream : undefined}
          host={fullHost}
          label={label}
          maxHeight={MAX_BLOCK_HEIGHT}
          onDiagnostics={onDiagnostics}
          onTiming={onTiming}
          onResult={onResult}
          renderPreviewNote={() => "Still being written: nothing is saved or sent yet."}
          renderUncertain={({ retry }) => {
            // A write with no answer: not failed, not saved for sure. The surface keeps the change on show and offers to ask again (the same request).
            retryWrite.current = retry;
            return (
              <span className="chat-uncertain" data-testid="block-uncertain">
                <span>Unconfirmed: the server has not confirmed your last change here. It may or may not be saved.</span>
                <Button type="button" variant="outline" size="md" data-testid="block-uncertain-retry" disabled={!!hold} onClick={retry}>Check again</Button>
              </span>
            );
          }}
          renderProblems={problemsText}
        />
      </GrowBox>
      {/* Always there, so that a reader's screen reader is told when a line appears in it. */}
      <div className="chat-block-notice" data-testid="block-notice" role="status" aria-live="polite" data-shown={notice || earlier || holdLine ? "" : undefined}>
        {notice || earlier || holdLine ? (
          <>
            <AlertIcon width={14} height={14} />
            <span className="chat-block-notice-lines">
              {/* The server takes no changes: what that means for this interface. Not a refusal, and not dismissible: it goes with the hold. */}
              {holdLine ? <span data-testid="block-hold">{holdLine}</span> : null}
              {notice ? <span data-testid="block-notice-text">{noticeText(notice)}</span> : null}
              {notice?.action === "unconfirmed" || earlier?.action === "unconfirmed" ? <Button type="button" variant="outline" size="md" className="chat-block-notice-retry" data-testid="block-action-retry" disabled={!!hold} onClick={() => pane?.retryAction()}>Check again</Button> : null}
              {/* A late answer to an earlier click: said as that, never as the result of the last one. */}
              {earlier ? <span data-testid="block-notice-earlier">{earlierText(earlier)}</span> : null}
            </span>
            {notice || earlier ? <Button type="button" variant="ghost" size="icon-md" className="chat-block-notice-dismiss" aria-label="Dismiss this notice" title="Dismiss" data-testid="block-notice-dismiss" onClick={() => noticed(dismissNotice(noticeState.current))}><CloseIcon width={13} height={13} /></Button> : null}
          </>
        ) : null}
      </div>
      <div className="chat-block-foot">
      {/* Offered for a finished interface only (the server's rule for a target). Floated to the
          end of the "Details" line; before it in the document, so it is reached first. */}
      {onChange && canChange(message) ? (
        <Button type="button" variant="ghost" size="md" className="chat-change" data-testid="change-interface" onClick={() => onChange(message.id)}>
          <EditIcon width={13} height={13} />Change this interface
        </Button>
      ) : null}
      <details className="chat-details" data-testid="block-details" data-delivery={message.delivery} data-source-frames={sourceFrames} data-frames={info.current.frames} data-status={info.current.status} data-codes={codes.join(",")}>
        <summary>
          <ChevronIcon width={12} height={12} className="chat-details-chevron" />
          <span>Details</span>
          <Badge appearance="soft" variant="muted" data-testid="delivery-tag">{how}</Badge>
          {codes.length ? <Badge appearance="soft" variant="warning">{codes.length === 1 ? codes[0] : `${codes.length} diagnostics`}</Badge> : null}
        </summary>
        <div className="chat-details-body">
          <p>
            {message.delivery === "oneshot"
              ? "One-shot: the page waited for the whole answer, then gave the surface its complete source in one step (no preview frames)."
              : fromSaved
                ? "Streamed when it was written. This page drew it from the saved source in one step (a reload, or a viewer who joined later)."
                : "Streamed: the source was appended as the model wrote it; each piece that compiled drew a preview frame, and the server's end of the turn finished it."}
          </p>
          <dl>
            <div><dt>surface</dt><dd>{identity.scopeId} / {identity.surfaceId} · generation {identity.surfaceGeneration}</dd></div>
            <div><dt>drawn as</dt><dd data-testid="block-primitives">portable/1 · {PRIMITIVES}</dd></div>
            <div><dt>status</dt><dd>{info.current.status} · {info.current.nodes} nodes · runtime epoch {info.current.epoch}</dd></div>
            <div><dt>frames</dt><dd><b data-testid="source-frames">{sourceFrames}</b> while the source arrived · {info.current.frames} in all</dd></div>
            <div><dt>source</dt><dd>revision {message.sourceRevision || "none yet"} · answered by {message.provider} · <span data-testid="block-revision-space" data-space={space.current.revisionSpace} data-revision={space.current.sourceRevision ?? ""}>{space.current.revisionSpace === "authority" ? `the interface runs at the server's revision ${space.current.sourceRevision}` : "the interface is a preview: nothing is saved or sent"}</span></dd></div>
          </dl>
          {rows.length ? (
            <table>
              <thead>
                <tr><th>session call</th><th>calls</th><th>frames</th><th>p50 ms</th><th>p95 ms</th><th>max ms</th><th>commit p95 ms</th></tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.kind}><td>{row.kind}</td><td>{row.calls}</td><td>{row.frames}</td><td>{ms(row.p50)}</td><td>{ms(row.p95)}</td><td>{ms(row.max)}</td><td>{row.frames ? ms(row.commitP95) : "–"}</td></tr>
                ))}
              </tbody>
            </table>
          ) : null}
          <div className="chat-details-log" data-testid="block-diagnostics">
            <b>Diagnostics</b> {counter.current === 0 ? "none" : `(${counter.current})`}
            {diagnostics.current.map((entry) => (
              <div key={entry.n}><code>{entry.diagnostic.code}</code> [{entry.expected ? "while unfinished, " : ""}{entry.kind}, {entry.diagnostic.phase}{entry.diagnostic.line === undefined ? "" : `, line ${entry.diagnostic.line}`}] {entry.diagnostic.message}</div>
            ))}
          </div>
          {lines.current.length ? (
            <div className="chat-details-log" data-testid="block-writes">
              <b>Shared state and actions</b>
              {lines.current.map((line, index) => (
                // oxlint-disable-next-line react/no-array-index-key -- An append-only log.
                <div key={index}>{line}</div>
              ))}
            </div>
          ) : null}
        </div>
      </details>
      </div>
    </div>
  );
}
