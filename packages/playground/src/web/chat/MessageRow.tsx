import type { ReactNode } from "react";
import { Avatar, Spinner, Tag, toast } from "@pika-lab/react";
import type { PikaTheme, ThemeMode } from "@pika-lab/react";
import type { ActorIdentity, AnonymityMode, SharedOpRequest, SharedSnapshot } from "@sprout/protocol";
import { CHAT_ROLE, DELIVERY_MODE, DESIGN_SYSTEM_ID, MESSAGE_STATUS } from "../../shared/constants";
import { parseMessageSegments } from "../../shared/parseMessage";
import { clock, formatSeconds, formatTimingSummary, fullDate } from "./channelConstants";
import { formatModelBadge } from "./chatSync";
import type { WireMessage } from "./chatSync";
import { ErrorIcon, ModelBrandIcon, ReplyIcon, SproutIcon, WarningIcon } from "./icons";
import { CopyButton, Markdown } from "./Markdown";
import { plainText, toMarkdownAst } from "./markdown";
import { LiveThinkingBlock, SproutCardBlock } from "./SproutCardBlock";
import type { PlaygroundClient, SubmitOpResponse } from "./usePlaygroundClient";

export interface MessageRowProps {
  readonly message: WireMessage;
  readonly chatId: string;
  readonly actor: ActorIdentity;
  readonly actorName: string;
  readonly anonymityMode: AnonymityMode;
  readonly pikaTheme?: PikaTheme;
  readonly themeMode: ThemeMode;
  readonly debugMode: boolean;
  readonly inspectedCardKey?: string | null;
  readonly onInspectCard?: (key: string) => void;
  readonly authenticated: boolean;
  readonly connLink: string;
  readonly busy: boolean;
  readonly cardSnapshots: Record<string, SharedSnapshot>;
  readonly client: PlaygroundClient;
  readonly onSubmitCardOp: (
    surfaceId: string,
    op: SharedOpRequest,
    designSystem: WireMessage["designSystem"],
  ) => Promise<SubmitOpResponse>;
  readonly onDraft: (text: string) => void;
  readonly onPendingLink: (link: { url: string; from: "message" | "guest" }) => void;
}

export function MessageRow({
  message: m,
  chatId,
  actor,
  anonymityMode,
  pikaTheme,
  themeMode,
  debugMode,
  inspectedCardKey,
  onInspectCard,
  authenticated,
  connLink,
  busy,
  cardSnapshots,
  client,
  onSubmitCardOp,
  onDraft,
  onPendingLink,
}: MessageRowProps): ReactNode {
  if (m.role === CHAT_ROLE.USER) {
    const name = m.author ?? "You";
    const initials = name.slice(0, 2).toUpperCase();
    const headId = `msg-head-${m.id}`;
    return (
      <article
        className="chat-msg chat-msg--user"
        aria-labelledby={headId}
        data-testid="message"
        data-kind="user"
      >
        <div className="chat-msg-avatar">
          <Avatar size="medium" className="chat-user-avatar">
            {initials}
          </Avatar>
        </div>
        <div className="chat-msg-content">
          <div className="chat-msg-head" id={headId}>
            <span className="chat-msg-sender">{name}</span>
            <time
              className="chat-msg-time"
              dateTime={new Date(m.createdAt).toISOString()}
              title={fullDate.format(m.createdAt)}
            >
              {clock.format(m.createdAt)}
            </time>
          </div>
          <div className="chat-msg-body" style={{ whiteSpace: "pre-wrap" }}>
            {m.content}
          </div>
        </div>
      </article>
    );
  }

  const open = Boolean(m.streaming);
  const msgModelBadge = formatModelBadge(m.provider, m.model);
  // Prefer typed server-segmented stream parts (zero per-chunk regex guessing, zero partial-fence flash);
  // fall back to `parseMessageSegments` seamlessly for legacy messages loaded from disk.
  const typedContentParts = Array.isArray(m.parts)
    ? m.parts.filter((p) => p.kind === "text" || p.kind === "sprout")
    : [];
  const segments =
    typedContentParts.length > 0 || (open && Array.isArray(m.parts))
      ? typedContentParts.map((p) =>
          p.kind === "sprout"
            ? {
                kind: "sprout" as const,
                content: p.content,
                closed: p.closed,
                surfaceId: p.surfaceId,
              }
            : {
                kind: "text" as const,
                content: p.content,
                closed: p.closed,
                surfaceId: undefined,
              },
        )
      : parseMessageSegments(m.content).map((seg, idx) => ({
          ...seg,
          surfaceId: seg.kind === "sprout" ? `${m.id}-${idx}` : undefined,
        }));
  const proseAll = segments
    .filter((s) => s.kind === "text")
    .map((s) => s.content)
    .join("\n")
    .trim();
  const statusWord = open
    ? m.delivery === DELIVERY_MODE.ONESHOT
      ? "Generating…"
      : "Writing…"
    : m.status === MESSAGE_STATUS.STOPPED
      ? "Stopped"
      : m.status === MESSAGE_STATUS.ERROR
        ? "Failed"
        : null;
  const headId = `msg-head-${m.id}`;

  return (
    <article
      className="chat-msg chat-msg--agent"
      aria-labelledby={headId}
      data-testid="message"
      data-kind="agent"
    >
      <div className="chat-msg-avatar">
        <Avatar size="medium" className="chat-agent-avatar" aria-label="Sprout">
          <SproutIcon size={16} />
        </Avatar>
      </div>
      <div className="chat-msg-content">
        <div className="chat-msg-head" id={headId}>
          <span className="chat-msg-sender">Sprout</span>
          {debugMode ? (
            <Tag size="tiny" bordered type="default">
              Agent
            </Tag>
          ) : null}
          {msgModelBadge ? (
            <Tag
              size="tiny"
              bordered
              type={msgModelBadge.isMock ? "default" : "primary"}
              icon={<ModelBrandIcon provider={m.provider} model={m.model} size={12} />}
              className={
                msgModelBadge.isMock ? "chat-model-badge chat-model-badge--mock" : "chat-model-badge"
              }
              title={msgModelBadge.detail}
              data-testid="message-model-badge"
            >
              {msgModelBadge.label}
            </Tag>
          ) : null}
          <time
            className="chat-msg-time"
            dateTime={new Date(m.createdAt).toISOString()}
            title={fullDate.format(m.createdAt)}
          >
            {clock.format(m.createdAt)}
          </time>
          {debugMode && m.autoRepaired ? (
            <Tag
              size="tiny"
              bordered={false}
              type="success"
              title="Verified and auto-repaired by server selfCheckSprout"
            >
              Auto-fixed
            </Tag>
          ) : null}
          {debugMode && !open && typeof m.timing?.firstTokenMs === "number" ? (
            <span className="chat-msg-timing" title={formatTimingSummary(m.timing) ?? undefined}>
              TTFT {formatSeconds(m.timing.firstTokenMs)}
            </span>
          ) : null}
          {statusWord ? (
            <span className="chat-msg-status" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {open ? <Spinner size="xs" aria-hidden /> : null}
              {statusWord}
            </span>
          ) : null}
        </div>
        <div className="chat-msg-body">
          <div className="chat-agent-body">
            {m.actionContext ? (
              <div className="chat-context">
                <ReplyIcon size={13} />
                <span>
                  Reply to <q>{m.actionContext.action}</q>, triggered by {m.actionContext.actor}
                </span>
              </div>
            ) : null}

            <LiveThinkingBlock
              reasoning={m.reasoning}
              streaming={open}
              delivery={m.delivery}
              hasAnswer={segments.length > 0}
              timing={m.timing}
              startedAt={m.createdAt}
            />

            {segments.map((seg, idx) =>
              seg.kind === "text" ? (
                <Markdown
                  // oxlint-disable-next-line react/no-array-index-key -- Ordered message segments.
                  key={idx}
                  text={seg.content}
                  open={open && idx === segments.length - 1}
                  caret={open && idx === segments.length - 1}
                  onLink={(url) => onPendingLink({ url, from: "message" })}
                />
              ) : (
                <SproutCardBlock
                  key={`${chatId}-${seg.surfaceId ?? `${m.id}-${idx}`}`}
                  cardKey={`card:${chatId}:${seg.surfaceId ?? `${m.id}-${idx}`}`}
                  surfaceId={seg.surfaceId ?? `${m.id}-${idx}`}
                  source={seg.content}
                  designSystem={m.designSystem ?? DESIGN_SYSTEM_ID.PIKA}
                  modelBadge={msgModelBadge}
                  pikaTheme={pikaTheme}
                  themeMode={themeMode}
                  debugMode={debugMode}
                  isInspected={inspectedCardKey === `card:${chatId}:${seg.surfaceId ?? `${m.id}-${idx}`}`}
                  building={open && !seg.closed}
                  truncatedStopped={!open && !seg.closed && m.status === MESSAGE_STATUS.STOPPED}
                  canRepair={authenticated && connLink === "live" && !busy && !msgModelBadge?.isMock}
                  repairing={open}
                  tolerantStreaming={open}
                  actor={actor}
                  anonymityMode={anonymityMode}
                  storedSnapshot={cardSnapshots[seg.surfaceId ?? `${m.id}-${idx}`]}
                  onInspect={onInspectCard}
                  onRepair={() => {
                    void client.repairMessage(chatId, m.id).catch((err) => {
                      toast.error("Auto-fix failed", {
                        description: err instanceof Error ? err.message : "Could not repair card",
                      });
                    });
                  }}
                  onSubmitOp={(op) => onSubmitCardOp(seg.surfaceId ?? `${m.id}-${idx}`, op, m.designSystem)}
                  onDraft={onDraft}
                  onOpenLink={(url) => onPendingLink({ url, from: "guest" })}
                />
              ),
            )}

            {!open && proseAll ? (
              <div className="chat-actions">
                <CopyButton label="Copy" text={() => plainText(toMarkdownAst(proseAll)).trim()} />
              </div>
            ) : null}

            {m.status === MESSAGE_STATUS.STOPPED ? (
              <div className="chat-notice" role="status">
                <WarningIcon size={14} />
                Stopped before the answer was finished.
              </div>
            ) : null}
            {m.status === MESSAGE_STATUS.ERROR && m.error ? (
              <div className="chat-notice chat-notice--error" role="alert">
                <ErrorIcon size={14} />
                Sprout could not finish this answer: {m.error}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}
