import type { KeyboardEvent, ReactNode, RefObject } from "react";
import { Banner, Button, Kbd, ScrollAreaTextarea } from "@pika-lab/react";
import type { ModelBadgeInfo } from "./chatSync";
import { ExternalLinkIcon, SendIcon, StopIcon, WarningIcon } from "./icons";

export interface ChannelComposerProps {
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly connLink: string;
  readonly activeModelBadge: ModelBadgeInfo | null;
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
  connLink,
  activeModelBadge,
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
    if (typeof window !== "undefined" && !window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) {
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
              <div className="chat-linkbar-actions">
                <Button attrType="button" quaternary size="small" onClick={onDismissPendingLink}>
                  Cancel
                </Button>
                <Button
                  attrType="button"
                  type="default"
                  size="small"
                  icon={<ExternalLinkIcon size={14} />}
                  iconPlacement="right"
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
            placeholder="Message Sprout…"
            data-testid="composer-input"
            value={draft}
            disabled={disabled}
            rows={1}
            onChange={(e) => onChangeDraft(e.currentTarget.value)}
            onKeyDown={handleKeyDown}
          />
          <div className="chat-composer-bar">
            <div className="chat-composer-left">
              <span className="chat-composer-hint">
                <Kbd size="small">Enter</Kbd> to send · <Kbd size="small" keys={["Shift", "Enter"]} /> new line
              </span>
            </div>
            <div className="chat-composer-send">
              {busy ? (
                <Button
                  attrType="button"
                  type="warning"
                  secondary
                  size="small"
                  aria-label="Stop generating"
                  title="Stop generating"
                  icon={<StopIcon size={14} />}
                  onClick={onStop}
                />
              ) : (
                <Button
                  attrType="submit"
                  type="primary"
                  size="small"
                  aria-label="Send"
                  disabled={!canSend}
                  icon={<SendIcon size={16} />}
                />
              )}
            </div>
          </div>
        </form>

        {connLink === "offline" || activeModelBadge?.isMock ? (
          <div className="chat-reason" aria-live="polite">
            {connLink === "offline" ? (
              <>
                <WarningIcon size={14} />
                Reconnecting to playground server…
              </>
            ) : (
              <span>Demo mode (model unavailable): try asking for a lunch poll, checklist, skills, or chart.</span>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
