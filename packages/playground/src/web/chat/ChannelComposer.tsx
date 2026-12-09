import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { Banner, Button, ScrollAreaTextarea, Switch } from "@pika-lab/react";
import { DESIGN_SYSTEM_META } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import type { ModelBadgeInfo } from "./chatSync";
import { AlertIcon, SendIcon, StopIcon } from "./icons";

export interface ChannelComposerProps {
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly token: string;
  readonly connLink: string;
  readonly debugMode: boolean;
  readonly designSystem: DesignSystemId;
  readonly activeModelBadge: ModelBadgeInfo | null;
  readonly streaming: boolean;
  readonly onStreaming: (on: boolean) => void;
  readonly draft: string;
  readonly onChangeDraft: (next: string) => void;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly canSend: boolean;
  readonly pendingLink: { url: string; from: "message" | "guest" } | null;
  readonly onDismissPendingLink: () => void;
  readonly onSubmit: () => void;
  readonly onStop: () => void;
}

export function ChannelComposer({
  inputRef,
  token,
  connLink,
  debugMode,
  designSystem,
  activeModelBadge,
  streaming,
  onStreaming,
  draft,
  onChangeDraft,
  disabled,
  busy,
  canSend,
  pendingLink,
  onDismissPendingLink,
  onSubmit,
  onStop,
}: ChannelComposerProps): ReactNode {
  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      event.key !== "Enter" ||
      event.shiftKey ||
      event.altKey ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    onSubmit();
  };

  return (
    <div className="chat-footer">
      <div className="chat-column">
        {pendingLink ? (
          <Banner
            type="info"
            className="chat-linkbar"
            title={
              pendingLink.from === "message"
                ? "Open this link from the agent's message?"
                : "An interface wants to open a link"
            }
            action={
              <div style={{ display: "flex", gap: 6 }}>
                <Button attrType="button" quaternary size="small" onClick={onDismissPendingLink}>
                  Cancel
                </Button>
                <Button
                  attrType="button"
                  type="primary"
                  size="small"
                  onClick={() => {
                    window.open(pendingLink.url, "_blank", "noopener,noreferrer");
                    onDismissPendingLink();
                  }}
                >
                  Open in new tab
                </Button>
              </div>
            }
          >
            <code>{pendingLink.url}</code>
          </Banner>
        ) : null}

        <form
          className="chat-composer"
          onSubmit={(e) => {
            e.preventDefault();
            onSubmit();
          }}
        >
          <ScrollAreaTextarea
            ref={inputRef}
            size="small"
            wrapperClassName="chat-composer-input-wrap"
            className="chat-composer-input"
            aria-label="Message Sprout"
            placeholder={
              !token ? "Open the page with its #token=… access link to write here" : "Message Sprout…"
            }
            data-testid="composer-input"
            value={draft}
            disabled={disabled}
            rows={1}
            onChange={(e) => onChangeDraft(e.currentTarget.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="chat-composer-bar">
            <div className="chat-composer-left">
              <label
                className="chat-switch"
                data-testid="streaming-toggle"
                title={
                  streaming
                    ? "Live streaming: render prose and Sprout UI progressively as real model tokens arrive."
                    : "One-shot: wait for the full model response before rendering the card."
                }
              >
                <Switch
                  size="small"
                  value={streaming}
                  onUpdateValue={onStreaming}
                  aria-label="Streaming"
                  data-testid="streaming-switch"
                />
                <span>Streaming</span>
              </label>
              <span className="chat-composer-hint">Enter to send · Shift+Enter for newline</span>
            </div>
            <div className="chat-composer-send">
              {busy ? (
                <Button
                  attrType="button"
                  type="error"
                  secondary
                  circle
                  size="small"
                  aria-label="Stop the answer"
                  title="Stop the answer"
                  icon={<StopIcon size={13} />}
                  onClick={onStop}
                />
              ) : (
                <Button
                  attrType="submit"
                  type="primary"
                  circle
                  size="small"
                  aria-label="Send"
                  disabled={!canSend}
                  icon={<SendIcon size={15} />}
                />
              )}
            </div>
          </div>
        </form>

        {!token || connLink === "offline" || debugMode ? (
          <div className="chat-reason" aria-live="polite">
            {!token ? (
              <>
                <AlertIcon size={12} />
                Open this page with the #token=… access link printed by the server to send messages.
              </>
            ) : connLink === "offline" ? (
              <>
                <AlertIcon size={12} />
                Reconnecting to playground server…
              </>
            ) : activeModelBadge?.isMock ? (
              <span>
                Scripted V2 mock (no LLM): try asking for a lunch poll, checklist, skills, or latency dashboard.
              </span>
            ) : (
              <span>
                Debug · {DESIGN_SYSTEM_META[designSystem].label}
                {activeModelBadge ? ` · ${activeModelBadge.detail}` : ""}
                {streaming ? " · streaming" : " · one-shot"}
              </span>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
