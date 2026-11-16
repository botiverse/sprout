/**
 * One viewer of the channel: its own connection to demo-server, its own copy of the
 * message log (chatStore), its own surfaces, the timeline and the composer. The page
 * shows one ("You") or two side by side ("You" and "Teammate"): two real clients of the
 * same server, so what one changes in an interface reaches the other as it would reach
 * another person.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Avatar,
  AvatarFallback,
  Banner,
  BannerAction,
  BannerDescription,
  BannerTitle,
  Button,
  Composer,
  ComposerActions,
  ComposerInput,
  ComposerMeta,
  ComposerRoot,
  ComposerSubmit,
  ComposerToolbar,
  EmptyState,
  EmptyStateContent,
  EmptyStateDescription,
  EmptyStateIcon,
  EmptyStateTitle,
  MessageList,
  MessageListDateDivider,
  MessageListNotice,
  Skeleton,
  Switch,
  toast,
} from "@botiverse/raft-ui";
import { createSourceStream } from "@genui/renderer-react";
import type { SproutHostAdapters } from "@genui/renderer-react";
import type { Prepared } from "@genui/session";
import type { ChatAgentMessage, ChatSendResponse, ServerEvent } from "../../../demo-server/src/wire";
import { trace, traceNow } from "../trace";
import { accessWords } from "../access";
import { LOG_REPLACED, ServerConnection, ServerError } from "../serverClient";
import type { ConnectionStatus, Transport } from "../serverClient";
import { NO_HOLD, holdWords, isUnconfirmed, reduceHold, saysNotTakingChanges } from "../durability";
import type { HealthAnswer, HoldEvent, ServerHold } from "../durability";
import { EMPTY_CHAT, agentActivity, applySent, pendingSend, reduceChat, sendStates, timeline } from "./chatStore";
import type { ChatState, PendingSend } from "./chatStore";
import { SUGGESTIONS, composerKey, composerStatus, deliveryOf, newClientMessageId } from "./composer";
import { sendFailure } from "./errors";
import type { Notice } from "./errors";
import { AlertIcon, ArrowDownIcon, CloseIcon, ReplyIcon, SendIcon, SproutIcon, StopIcon } from "./icons";
import { MessageRow, timeOf } from "./MessageRow";
import { StickToEnd } from "./scrollStick";
import { FeedRegistry } from "./surfaceFeed";
import { aboutIndex, attemptAfterSend, chatSendBody, choiceAfterSend, escapeClearsTarget, holdAfterLogChange, resolveChoice, sendAttempt } from "./target";
import type { SendAttempt, SendOutcome, TargetChoice } from "./target";

/** The demo's one channel. Every message's interface is its own surface inside this scope. */
export const CHANNEL_SCOPE = "channel-generative-ui";
export const CHANNEL_NAME = "generative-ui";
/** Interfaces kept running per viewer; older ones rest until opened (the page's guest budget). */
const LIVE_BLOCKS = 8;
/** This tab's viewers. A claim, not an account: the demo has none. */
const TAB = Math.random().toString(36).slice(2, 8);

export interface ServerInfo {
  /** The server is up but takes no changes (durability.ts), or null. */
  hold: ServerHold | null;
  link: ConnectionStatus;
  detail?: string;
  transport: Transport;
  provider: string | null;
  model: string | null;
  hasToken: boolean;
}

export interface ChannelViewProps {
  role: "you" | "mate";
  engine: Prepared | null;
  /** Shown as a strip above the timeline when two viewers are side by side. */
  split: boolean;
  streaming: boolean;
  onStreaming(on: boolean): void;
  onServer?(info: ServerInfo): void;
}

interface PendingLink {
  url: string;
  /** "message": a link in the agent's own words. */
  from: "link" | "guest" | "message";
}


export function ChannelView({ role, engine, split, streaming, onStreaming, onServer }: ChannelViewProps) {
  const viewerId = `${role}-${TAB}`;
  const [connection] = useState(() => new ServerConnection());
  const [registry] = useState(() => new FeedRegistry(() => createSourceStream()));
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const chatRef = useRef(chat);
  const [link, setLink] = useState<{ status: ConnectionStatus; detail?: string }>({ status: connection.token ? "connecting" : "no-token" });
  const [transport, setTransport] = useState(connection.transport);
  const [health, setHealth] = useState<{ provider: string; model: string | null } | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingLink | null>(null);
  const lastAttempt = useRef<SendAttempt | null>(null);
  /** "Change this interface": the message the next one is about, and the log it is a message
   *  of (target.ts, TargetChoice). A choice of another log, or of a message that is not a
   *  finished interface (any more), is no target: `target` below. */
  const [choice, setChoice] = useState<TargetChoice | null>(null);
  const choiceRef = useRef(choice);
  choiceRef.current = choice;
  /** The log was replaced while an interface was chosen: said by the composer until the person chooses again. */
  const [targetLost, setTargetLost] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [pending, setPending] = useState<readonly PendingSend[]>([]);
  /** The send that is out, if one is: its words, and whether a log change has retired it
   *  (its answer, when it comes, then ends nothing but itself). */
  const out = useRef<{ text: string; retired: boolean } | null>(null);
  /** Sends that were answered "unconfirmed", by clientMessageId: the whole first intent (id,
   *  words, interface, delivery), kept so that "Send again" is that SAME message. */
  const unconfirmed = useRef(new Map<string, SendAttempt>());
  /** What the server said about taking changes (durability.ts): set and cleared by its word only. */
  const [holding, setHolding] = useState(NO_HOLD);
  const holdingRef = useRef(holding);
  const heard = useCallback((event: HoldEvent) => {
    const next = reduceHold(holdingRef.current, event);
    holdingRef.current = next;
    setHolding(next);
  }, []);
  /** GET /api/health, judged by when and on which connection attempt it was asked. `afterHello`:
   *  this attempt has just greeted (its log was read again), so "ready" may resume operation. */
  const askHealth = useCallback((afterHello: boolean, generation = connection.connectionGeneration) => {
    const asked = holdingRef.current.clock;
    connection.request<HealthAnswer>("GET", "/api/health", undefined, [200, 503]).then((answer) => {
      if (typeof answer.provider === "string") setHealth({ provider: answer.provider, model: answer.model ?? null });
      heard({ type: "health", generation, asked, afterHello, notReady: answer.notReady ?? null });
    }, () => undefined);
  }, [connection, heard]);

  /** Every change of the log goes through here, outside React's render: the surfaces'
   *  stream handles are fed first, then the page is told. */
  const put = useCallback((next: ChatState) => {
    if (next === chatRef.current) return;
    const replaced = next.epoch !== chatRef.current.epoch;
    chatRef.current = next;
    registry.sync(next.messages, next.epoch);
    if (replaced) {
      // Another log: its ids mean other messages. The chosen interface and the retry identity
      // are of the old one and go NOW, in the same update as the new log (never one render in
      // which the old choice reads as a message of the new log). The words in the box stay.
      const hold = holdAfterLogChange(choiceRef.current, lastAttempt.current, next.epoch);
      lastAttempt.current = hold.attempt;
      choiceRef.current = hold.choice;
      setChoice(hold.choice);
      if (hold.lost) setTargetLost(true);
      // A send that is still out was made to the old log. It is over for this view NOW, not
      // when (or if) its answer comes: its echo goes with the old rows, the composer is free,
      // and its words are back in the box (unless the person has written something since).
      const task = out.current;
      // An unconfirmed send was made to the old log too: its words come back the same way.
      const lost = task && !task.retired ? task.text : ([...unconfirmed.current.values()].at(-1)?.text ?? null);
      unconfirmed.current.clear();
      setPending([]);
      if (task && !task.retired) {
        task.retired = true;
        out.current = null;
        setSending(false);
      }
      if (lost !== null) {
        setDraft((held) => (held === "" ? lost : held));
        const failure = sendFailure({ status: 409, code: LOG_REPLACED });
        toast.warning(failure.title, { description: failure.description });
      }
    }
    setChat(next);
  }, [registry]);

  useEffect(() => connection.onTransport(setTransport), [connection]);
  useEffect(() => {
    if (!connection.token) return;
    const onEvent = (event: ServerEvent, generation: number) => {
      // A (re)connect: who answers may have changed with the server, and whether it is ready.
      // Asked AFTER this attempt's greeting has put the log here again (it comes before `hello`).
      if (event.type === "hello") askHealth(true, generation);
      // The host stopped taking writes. Nothing held is changed by that (no message is
      // failed, no request resent); it is this connection attempt's word (durability.ts).
      if (event.type === "halted") heard({ type: "halted", generation, code: event.code, reason: event.message });
      put(reduceChat(chatRef.current, event));
    };
    return connection.connect(CHANNEL_SCOPE, viewerId, onEvent, (status, detail) => {
      setLink({ status, ...(detail ? { detail } : {}) });
      if (status === "live") setNotice((held) => (held?.place === "banner" ? null : held));
      // No event stream: a server that is up and not ready says so at its health (it has no stream at all).
      if (status === "unreachable") askHealth(false);
    });
  }, [connection, put, viewerId, askHealth, heard]);
  useEffect(() => {
    onServer?.({ hold: holding.hold, link: link.status, ...(link.detail ? { detail: link.detail } : {}), transport, provider: health?.provider ?? null, model: health?.model ?? null, hasToken: connection.token !== null });
  }, [onServer, link, transport, health, connection, holding.hold]);

  // ---- the timeline's scroll --------------------------------------------------------------
  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [stick] = useState(() => new StickToEnd());
  const [away, setAway] = useState<{ stuck: boolean; unseen: number }>({ stuck: true, unseen: 0 });
  // The log's rows and what is left of the local echoes, under keys that do not change
  // when the server's message takes an echo's place (chatStore, timeline).
  const hold = holding.hold;
  // The server does not accept this page's access token (said by its answers: ServerConnection.accessRefused).
  // And why: the cause of the refusal that stands (null: accepted). The token hint is for "authentication" only (access.ts).
  const [accessCause, setAccessCause] = useState(connection.accessRefused ? connection.accessCause ?? "unknown" : null);
  useEffect(() => {
    setAccessCause(connection.accessRefused ? connection.accessCause ?? "unknown" : null);
    return connection.onAccess((refused, cause) => setAccessCause(refused ? cause ?? "unknown" : null));
  }, [connection]);
  const accessRefused = accessCause !== null;
  // The sends that went unconfirmed: unconfirmed until a server is confirmed ready, then what the re-read log says.
  const sends = useMemo(() => sendStates(chat.messages, pending, holding.readyCount, hold !== null), [chat.messages, pending, holding.readyCount, hold]);
  const notKept = useMemo(() => new Set([...sends.states].filter(([, state]) => state === "not-kept").map(([id]) => id)), [sends]);
  const rows = useMemo(() => timeline(chat, pending, notKept), [chat, pending, notKept]);
  // An echo whose answer is awaited (a send that is out, or just answered); not one that waits for a confirmation.
  const echoing = pending.some((p) => !p.unconfirmed && rows.some((row) => row.echo && row.message.id === p.agent.id));
  useEffect(() => {
    // Kept: the log has the message, so it is an ordinary one. Its echo and its retry identity have done their work.
    if (sends.settled.length === 0) return;
    for (const id of sends.settled) {
      unconfirmed.current.delete(id);
      if (lastAttempt.current?.id === id) lastAttempt.current = null;
    }
    setPending((held) => held.filter((p) => !sends.settled.includes(p.clientMessageId)));
  }, [sends]);
  const count = rows.length;
  const countRef = useRef(count);
  countRef.current = count;
  const report = useCallback(() => setAway((held) => (held.stuck === stick.stuck && held.unseen === stick.unseen ? held : { stuck: stick.stuck, unseen: stick.unseen })), [stick]);
  // Following the end is a glide, not a jump: each frame the list moves a part of the way
  // to its end (a new line of text is ~8 frames), re-aimed every frame because the end
  // itself moves while an answer is revealed and its interface grows. It is the page's own
  // move in small instant steps (never the browser's smooth scroll, which would still be
  // on its way to an old end). A long way (the first load, a jump) is gone at once, and so
  // is everything for a reader who asked for less motion.
  const glide = useRef<number | null>(null);
  const seen = useRef(0);
  const follow = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const grew = countRef.current - seen.current;
    seen.current = countRef.current;
    const to = stick.onContent(list, countRef.current);
    if (to !== null && Math.abs(list.scrollTop - to) > 1) {
      const calm = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (calm || grew > 2 || to - list.scrollTop > list.clientHeight || to < list.scrollTop) list.scrollTo({ top: to, behavior: "instant" });
      else if (glide.current === null) {
        const step = () => {
          glide.current = null;
          const now = listRef.current;
          if (!now || !stick.stuck) return;
          const end = Math.max(0, now.scrollHeight - now.clientHeight);
          const left = end - now.scrollTop;
          if (left <= 0.5) return;
          now.scrollTo({ top: left > now.clientHeight ? end : now.scrollTop + Math.min(left, Math.max(1, Math.ceil(left * 0.28))), behavior: "instant" });
          glide.current = requestAnimationFrame(step);
        };
        glide.current = requestAnimationFrame(step);
      }
    }
    report();
  }, [stick, report]);
  useEffect(() => () => {
    if (glide.current !== null) cancelAnimationFrame(glide.current);
  }, []);
  useLayoutEffect(follow, [follow, rows, chat.loaded]);
  // A block that grows (a streamed interface, an opened disclosure) is new content too, and
  // so is a list that got shorter (a banner, a taller composer). Observed from a ref
  // callback: the list may put its content in the page after this component's effects ran.
  const observer = useRef<ResizeObserver | null>(null);
  const observe = useCallback((element: HTMLElement | null, which: "list" | "content") => {
    if (which === "list") listRef.current = element as HTMLDivElement | null;
    else contentRef.current = element as HTMLDivElement | null;
    if (typeof ResizeObserver === "undefined") return;
    observer.current ??= new ResizeObserver(() => follow());
    observer.current.disconnect();
    if (listRef.current) observer.current.observe(listRef.current);
    if (contentRef.current) observer.current.observe(contentRef.current);
  }, [follow]);
  const setList = useCallback((element: HTMLDivElement | null) => observe(element, "list"), [observe]);
  const setContent = useCallback((element: HTMLDivElement | null) => observe(element, "content"), [observe]);
  useEffect(() => () => observer.current?.disconnect(), []);
  const toEnd = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    list.scrollTo({ top: stick.toEnd(list), behavior: "instant" });
    report();
  }, [stick, report]);
  // Whose scroll it is: the reader's hand was on the list a moment ago (or still holds its scrollbar).
  const hand = useRef(0);
  const touched = useCallback(() => void (hand.current = Math.max(hand.current, performance.now() + 700)), []);
  // A press beside the messages is the list's scrollbar being held; a press on a message
  // (a button of an interface) is not the reader scrolling.
  const held = useCallback((event: { target: EventTarget | null }) => {
    if (event.target instanceof Node && contentRef.current?.contains(event.target)) return;
    hand.current = Infinity;
    window.addEventListener("pointerup", () => void (hand.current = performance.now() + 700), { once: true });
  }, []);
  const onJump = useCallback((messageId: string) => {
    stick.leave();
    report();
    contentRef.current?.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`)?.scrollIntoView({ block: "center", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [stick, report]);

  // ---- sending ----------------------------------------------------------------------------
  const activity = agentActivity(chat);
  const status = composerStatus({ hasToken: connection.token !== null, link: link.status, agentBusy: activity.busy || echoing, sending: sending && !echoing, text: draft, hold: hold ? holdWords(hold).composer : null, accessRefused, accessCause });
  const target = useMemo(() => resolveChoice(chat, choice), [chat, choice]);
  /** A message the server came back without can be sent again when a message could be sent at all. */
  const canResend = !hold && !accessRefused && link.status === "live" && !activity.busy && !echoing && !sending;
  const onChange = useCallback((messageId: string) => {
    // A choice of the log as it is now.
    setChoice({ messageId, epoch: chatRef.current.epoch });
    setTargetLost(false);
    inputRef.current?.focus();
  }, []);
  const dropTarget = useCallback(() => {
    setChoice(null);
    setTargetLost(false);
    // The strip (and the button that was pressed) goes: the place to be is the textbox.
    inputRef.current?.focus();
  }, []);
  const send = useCallback(async (text: string, chosen: TargetChoice | null = null, again: SendAttempt | null = null) => {
    const about = chosen?.messageId ?? null;
    /** The log this send is made in. An answer that comes back into another one is not used. */
    const epoch = chatRef.current.epoch;
    // The same words about the same interface again after a failure are the same message: its
    // id AND the delivery it was first sent with, whatever the switch says now (target.ts, sendAttempt).
    // `again`: "Send again" of a message the server came back without: that attempt itself, whole.
    const attempt = again ?? sendAttempt(lastAttempt.current, text, about, deliveryOf(streaming), newClientMessageId);
    lastAttempt.current = attempt;
    const task = { text, retired: false };
    out.current = task;
    setSending(true);
    setNotice(null);
    // At once, before the server is asked: the message and the agent's "thinking" row.
    const delivery = attempt.delivery;
    if (trace) trace({ k: "send", t: traceNow(), clientMessageId: attempt.id });
    setPending((held) => [...held.filter((p) => p.clientMessageId !== attempt.id), pendingSend(attempt.id, text, viewerId, delivery, about)]);
    setDraft((held) => (held.trim() === text ? "" : held));
    stick.stuck = true;
    let outcome: SendOutcome = { ok: true };
    let kept = false;
    try {
      const sent = await connection.request<ChatSendResponse>("POST", "/api/chat/send", chatSendBody({ viewerId, scopeId: CHANNEL_SCOPE, clientMessageId: attempt.id, text, delivery, targetId: about }));
      // Retired by a log change (above): whatever the old server answered is nobody's business now.
      if (task.retired) return;
      // The connection refuses such an answer itself (LOG_REPLACED); the same rule on the log this view holds.
      if (chatRef.current.epoch !== epoch) throw new ServerError(409, LOG_REPLACED, "the server was started again with another log while this message was on its way");
      put(applySent(chatRef.current, sent));
      setTargetLost(false);
      unconfirmed.current.delete(attempt.id);
    } catch (error) {
      // Retired: the words went back and the person was told when the log changed. This late
      // end touches nothing of the new log's composer (its draft, its own send, its notices).
      if (task.retired) return;
      outcome = error instanceof ServerError ? { ok: false, status: error.status, code: error.code } : { ok: false };
      // The server says it takes no changes: its health says why (the banner), whatever became of this send.
      if (saysNotTakingChanges(outcome)) askHealth(false);
      if (isUnconfirmed(outcome)) {
        // UNCONFIRMED: the message may be saved. It is not failed and not "not sent": its two
        // rows stay, marked; the words do NOT go back into the box (they would be written a
        // second time); the attempt is kept whole, so whatever is sent later for it is the same
        // message under the same id; nothing is sent again by itself.
        kept = true;
        unconfirmed.current.set(attempt.id, attempt);
        const readyCount = holdingRef.current.readyCount;
        setPending((held) => held.map((p) => (p.clientMessageId === attempt.id ? { ...p, unconfirmed: { readyCount } } : p)));
      } else {
        // Not sent: the echo goes, the words come back to the composer.
        setDraft((held) => (held === "" ? text : held));
        const failure = sendFailure(error instanceof ServerError ? error : {});
        if (failure.place === "banner") setNotice(failure);
        else (failure.tone === "error" ? toast.error : toast.warning)(failure.title, { description: failure.description });
      }
    } finally {
      // A retired send ends here and nowhere else: `sending`, the echoes and the choice are the new log's.
      if (!task.retired) {
        if (out.current === task) out.current = null;
        if (lastAttempt.current === attempt) lastAttempt.current = attemptAfterSend(attempt, outcome);
        // Sent: the target is let go. Not sent: it stays with the words, unless it is gone (target.ts).
        // It never puts one back, and never touches a choice made since (choiceAfterSend).
        // (An unconfirmed send has taken its target with it, in its attempt: the strip goes as for a sent one.)
        setChoice((held) => choiceAfterSend(held, chosen, kept ? { ok: true } : outcome));
        if (!kept) setPending((held) => held.filter((p) => p.clientMessageId !== attempt.id));
        setSending(false);
      }
    }
  }, [connection, viewerId, streaming, put, stick, askHealth]);
  /** "Send again" of a message that was not kept: the same message, under the same id. */
  const resend = useCallback((clientMessageId: string) => {
    const attempt = unconfirmed.current.get(clientMessageId);
    if (!attempt) return;
    void send(attempt.text, attempt.targetId === null ? null : { messageId: attempt.targetId, epoch: chatRef.current.epoch }, attempt);
  }, [send]);
  const submit = () => {
    if (status.canSend) void send(draft.trim(), target ? choice : null);
  };
  const stop = useCallback((message: ChatAgentMessage) => {
    connection.request("POST", `/api/generate/${encodeURIComponent(message.turnId)}/cancel`, {}).catch(() => toast.warning("Could not stop the answer", { description: "It may have finished already, or the server can't be reached." }));
  }, [connection]);

  // ---- what every block of this viewer shares -----------------------------------------------
  const host = useMemo<SproutHostAdapters>(() => ({
    // Nothing remote is loaded for a generated interface, and a link only asks.
    resolveResource: () => null,
    openLink: (url, info) => setPendingLink({ url, from: info.from }),
  }), []);
  // A link in the agent's words goes the same way as one in an interface: nothing opens until the reader says so.
  const onLink = useCallback((url: string) => setPendingLink({ url, from: "message" }), []);
  const byId = useMemo(() => new Map(chat.messages.map((m) => [m.id, m])), [chat.messages]);
  const about = useMemo(() => aboutIndex(chat.messages), [chat.messages]);
  const echoAbout = useMemo(() => new Map(pending.flatMap((p) => (p.agent.cause.kind === "generate" && p.agent.cause.targetMessageId !== undefined ? [[p.clientMessageId, p.agent.cause.targetMessageId] as const] : []))), [pending]);
  const replies = useMemo(() => {
    const map = new Map<string, ChatAgentMessage[]>();
    for (const m of chat.messages) {
      if (m.kind !== "agent" || m.cause.kind !== "action") continue;
      const list = map.get(m.cause.messageId) ?? [];
      list.push(m);
      map.set(m.cause.messageId, list);
    }
    return map;
  }, [chat.messages]);
  const liveIds = useMemo(() => new Set(chat.messages.filter((m) => m.kind === "agent" && m.surface !== null).slice(-LIVE_BLOCKS).map((m) => m.id)), [chat.messages]);
  const NO_REPLIES = useMemo<ChatAgentMessage[]>(() => [], []);

  const scripted = health?.provider === "scripted";
  const empty = chat.loaded && count === 0;
  const first = rows[0]?.message;
  let banner: ReactNode = null;
  if (connection.token && hold) {
    // The server answers, and says it takes no changes: its own state, not "can't be reached",
    // and apart from any one request's "unconfirmed" (those are said on their rows).
    const words = holdWords(hold);
    banner = (
      <Banner status="warning" size="sm" className="chat-banner" data-testid="banner-hold" data-hold={hold.kind} data-code={hold.code}>
        <BannerTitle>{words.title}</BannerTitle>
        <BannerDescription>{words.description}{hold.kind === "not-ready" ? <> What it says: <span data-testid="banner-hold-reason">{hold.reason}</span> (<code>{hold.code}</code>)</> : null}</BannerDescription>
      </Banner>
    );
  } else if (!connection.token) {
    banner = (
      <Banner status="info" size="sm" className="chat-banner" data-testid="banner-no-token">
        <BannerTitle>This page was opened without the demo's access link</BannerTitle>
        <BannerDescription>You can look around, but nothing can be sent or saved. Open the address the server printed when it started (it ends in <code>#token=…</code>).</BannerDescription>
      </Banner>
    );
  } else if (accessRefused || link.status === "unreachable") {
    // By the server's answer and its cause (serverClient.ts, accessCauseOf), not by the words of its message.
    const words = accessCause ? accessWords(accessCause) : null;
    banner = (
      <Banner status="warning" size="sm" className="chat-banner" data-testid="banner-unreachable" data-access={words ? "refused" : undefined} data-cause={accessCause ?? undefined}>
        <BannerTitle>{words ? words.bannerTitle : "Can't reach the demo server"}</BannerTitle>
        <BannerDescription>{words ? words.bannerDescription : "Trying again by itself. What you see is the last known state; nothing new is saved until it is back."}</BannerDescription>
      </Banner>
    );
  } else if (notice) {
    banner = (
      <Banner status="warning" size="sm" className="chat-banner" data-testid="banner-notice">
        <BannerTitle>{notice.title}</BannerTitle>
        <BannerDescription>{notice.description}</BannerDescription>
        <BannerAction><Button variant="ghost" size="md" onClick={() => setNotice(null)}>Dismiss</Button></BannerAction>
      </Banner>
    );
  }

  const placeholder = `Message #${CHANNEL_NAME}`;
  const targetLabel = target ? `Say what to change in the interface from ${timeOf(target.at)}` : null;
  return (
    <section className="chat-pane" data-testid={`pane-${role}`} data-loaded={chat.loaded ? "" : undefined} aria-label={role === "you" ? "Your view of the channel" : "Teammate's view of the channel"}>
      {split ? (
        <div className="chat-pane-title">
          <Avatar size="2xs" type="human"><AvatarFallback>{role === "you" ? "Y" : "T"}</AvatarFallback></Avatar>
          <b>{role === "you" ? "You" : "Teammate"}</b>
          <span>{role === "you" ? "your view" : "a second viewer of the same channel, as another person would see it"}</span>
        </div>
      ) : null}
      {banner}
      <div className="chat-timeline" onPointerDown={held}>
        <MessageList ref={setList} onWheel={touched} onTouchMove={touched} onKeyDown={touched} onScroll={() => {
          if (listRef.current) stick.onScroll(listRef.current, performance.now() < hand.current);
          report();
        }} aria-busy={!chat.loaded && connection.token !== null} data-testid="timeline">
          <div className="chat-column" ref={setContent}>
            {connection.token !== null && !chat.loaded ? (
              <div className="chat-skeleton" data-testid="skeleton" aria-hidden>
                {[0, 1, 2].map((n) => (
                  <div key={n} className="chat-skeleton-row">
                    <Skeleton variant="circle" className="size-9 shrink-0" />
                    <div className="chat-skeleton-lines">
                      <Skeleton variant="line" className="h-3 w-32" />
                      <Skeleton variant="line" className={n === 1 ? "h-3 w-3/5" : "h-3 w-4/5"} />
                      {n === 1 ? <Skeleton variant="block" className="h-24 w-full" /> : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
            {empty || connection.token === null ? (
              <EmptyState className="chat-empty" data-testid="empty-state">
                <EmptyStateContent>
                  <EmptyStateIcon><SproutIcon width={24} height={24} /></EmptyStateIcon>
                  <EmptyStateTitle>This is the start of #{CHANNEL_NAME}</EmptyStateTitle>
                  <EmptyStateDescription>
                    Ask for a small tool and the agent answers with a working interface, drawn right in its message. What you do in it is saved and shared with everyone in the channel, and its buttons can call the agent back.
                  </EmptyStateDescription>
                </EmptyStateContent>
              </EmptyState>
            ) : null}
            {count > 0 ? (
              <>
                <div className="chat-start"><MessageListNotice>Beginning of #{CHANNEL_NAME}</MessageListNotice></div>
                <MessageListDateDivider><time dateTime={new Date(first!.at).toISOString().slice(0, 10)}>{new Intl.DateTimeFormat(undefined, { dateStyle: "long" }).format(first!.at)}</time></MessageListDateDivider>
              </>
            ) : null}
            {rows.map(({ key, message }) => {
              // What a person's message was about: the message says it; an echo's answer row carries it until then.
              const aboutId = message.kind === "user" ? (message.targetMessageId ?? about.get(message.id) ?? echoAbout.get(message.clientMessageId)) : undefined;
              // The person's message of a send that went unconfirmed, and the row of its answer.
              const asked = message.kind === "user" ? message : message.cause.kind === "generate" ? byId.get(message.cause.userMessageId) : undefined;
              const sentAs = asked?.kind === "user" ? asked.clientMessageId : /^pending-a-/.test(message.id) ? message.id.slice("pending-a-".length) : null;
              const sendState = sentAs === null ? undefined : sends.states.get(sentAs);
              return (
                <MessageRow
                  key={key}
                  message={message}
                  replies={replies.get(message.id) ?? NO_REPLIES}
                  origin={message.kind === "agent" && message.cause.kind === "action" ? ((byId.get(message.cause.messageId) as ChatAgentMessage | undefined) ?? null) : null}
                  input={registry.input(message.id)}
                  engine={engine}
                  connection={connection}
                  viewerId={viewerId}
                  host={host}
                  autoLive={liveIds.has(message.id)}
                  onJump={onJump}
                  onLink={onLink}
                  aboutId={aboutId}
                  aboutAt={aboutId === undefined ? undefined : byId.get(aboutId)?.at}
                  onChange={connection.token ? onChange : undefined}
                  hold={hold}
                  sendState={sendState}
                  onResend={sendState === "not-kept" && message.kind === "user" && canResend ? () => resend(message.clientMessageId) : undefined}
                />
              );
            })}
            <div className="chat-end" aria-hidden />
          </div>
        </MessageList>
        {away.stuck ? null : (
          <div className="chat-jump">
            <Button variant="outline" size="md" onClick={toEnd} data-testid="jump-latest"><ArrowDownIcon width={14} height={14} />{away.unseen > 0 ? `${away.unseen} new ${away.unseen === 1 ? "message" : "messages"}` : "Jump to latest"}</Button>
          </div>
        )}
      </div>
      <div className="chat-footer">
        <div className="chat-column">
          {pendingLink ? (
            <Banner status="info" size="sm" className="chat-linkbar" data-testid="link-bar">
              <BannerTitle>{pendingLink.from === "message" ? "Open this link from the agent's message?" : "An interface wants to open a link"}</BannerTitle>
              <BannerDescription><code>{pendingLink.url}</code></BannerDescription>
              <BannerAction>
                <Button variant="ghost" size="md" onClick={() => setPendingLink(null)}>Don't open</Button>
                <Button variant="default" size="md" onClick={() => {
                  window.open(pendingLink.url, "_blank", "noopener,noreferrer");
                  setPendingLink(null);
                }}>Open in a new tab</Button>
              </BannerAction>
            </Banner>
          ) : null}
          {empty && connection.token !== null ? (
            <div className="chat-suggestions" data-testid="suggestions">
              {SUGGESTIONS.map((text) => (
                <Button key={text} variant="outline" size="md" disabled={status.disabled || activity.busy || link.status !== "live"} onClick={() => void send(text)}>{text}</Button>
              ))}
            </div>
          ) : null}
          {target ? (
            <div className="chat-target" id={`chat-target-${role}`} role="group" aria-label="This message is about an interface" data-testid="composer-target" data-target={target.id}>
              <ReplyIcon width={13} height={13} />
              <span className="chat-target-text">
                About <button type="button" className="chat-link" data-testid="composer-target-jump" onClick={() => onJump(target.id)}>the interface from {timeOf(target.at)}</button>
              </span>
              <Button type="button" variant="ghost" size="icon-md" className="chat-target-dismiss" aria-label="Stop changing that interface" title="Stop changing that interface" data-testid="composer-target-dismiss" onClick={dropTarget}><CloseIcon width={14} height={14} /></Button>
            </div>
          ) : null}
          {targetLost && !target ? (
            <div className="chat-target" role="status" data-testid="composer-target-lost">
              <AlertIcon width={13} height={13} />
              <span className="chat-target-text chat-target-wrap">The server came back with another message log, so the interface you chose is not there any more. Your words are still in the box: choose an interface again, or send them as a new message.</span>
              <Button type="button" variant="ghost" size="icon-md" className="chat-target-dismiss" aria-label="Dismiss this notice" title="Dismiss" data-testid="composer-target-lost-dismiss" onClick={() => setTargetLost(false)}><CloseIcon width={14} height={14} /></Button>
            </div>
          ) : null}
          <ComposerRoot onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}>
            <Composer>
              <ComposerInput
                ref={inputRef}
                aria-label={targetLabel ?? placeholder}
                aria-describedby={target ? `chat-target-${role}` : undefined}
                placeholder={status.disabled && connection.token === null ? "Open the page with its access link to write here" : target ? "Say what to change…" : placeholder}
                data-testid="composer-input"
                value={draft}
                disabled={status.disabled}
                rows={1}
                onChange={(event) => setDraft(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (escapeClearsTarget({ key: event.key, isComposing: event.nativeEvent.isComposing }, draft, target !== null)) {
                    event.preventDefault();
                    setChoice(null);
                    return;
                  }
                  if (composerKey({ key: event.key, shiftKey: event.shiftKey, altKey: event.altKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode }) !== "send") return;
                  event.preventDefault();
                  submit();
                }}
              />
              <ComposerToolbar>
                <ComposerActions>
                  <label className="chat-switch" title="On: the answer appears while the model writes it and its interface is drawn progressively. Off: the whole answer appears at once and its interface is drawn in one step.">
                    <Switch checked={streaming} onCheckedChange={(on) => onStreaming(on)} aria-label="Streaming" data-testid="streaming-switch" />
                    <span>Streaming</span>
                  </label>
                </ComposerActions>
                <ComposerMeta>
                  {/* One button in one place: it stops while an answer is being written, else it sends. */}
                  {activity.stoppable && !hold
                    ? <Button type="button" variant="default" size="icon-md" className="chat-stop" aria-label="Stop the answer" title="Stop the answer" data-testid="stop-button" onClick={() => stop(activity.stoppable!)}><StopIcon width={14} height={14} /></Button>
                    : <ComposerSubmit size="icon-md" aria-label="Send" data-testid="send-button" disabled={!status.canSend}><SendIcon /></ComposerSubmit>}
                </ComposerMeta>
              </ComposerToolbar>
            </Composer>
          </ComposerRoot>
          <div className="chat-reason" data-testid="composer-reason" aria-live="polite">
            {status.reason ? <><AlertIcon width={12} height={12} />{status.reason}</> : scripted ? <span data-testid="scripted-note">Scripted server, no model: it answers <q>to-do list</q>, <q>checklist</q> and <q>counter</q> with canned interfaces.</span> : <span>Enter to send · Shift+Enter for a new line{target ? " · Esc in the empty box stops changing that interface" : ""}{streaming ? "" : " · one-shot answers"}</span>}
          </div>
        </div>
      </div>
    </section>
  );
}
