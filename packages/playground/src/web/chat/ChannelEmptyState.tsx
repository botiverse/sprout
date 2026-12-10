import type { ReactNode } from "react";
import { Empty } from "@pika-lab/react";
import { SUGGESTION_CARDS } from "./channelConstants";
import { SparklesIcon, SproutIcon } from "./icons";

export interface ChannelEmptyStateProps {
  readonly chatTitle: string;
  readonly authenticated: boolean;
  readonly chatId: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly onSendPrompt: (prompt: string) => void;
}

export function ChannelEmptyState({
  chatTitle,
  authenticated,
  chatId,
  disabled,
  busy,
  onSendPrompt,
}: ChannelEmptyStateProps): ReactNode {
  return (
    <div className="chat-column">
      <div className="chat-empty">
        <Empty
          size="large"
          icon={
            <div className="chat-empty-emblem">
              <SproutIcon size={26} />
            </div>
          }
          title={chatTitle !== "New chat" ? chatTitle : "What should we build?"}
          description="Describe any interactive tool, explainer, poll, or dashboard — Sprout streams a live component directly inside the conversation."
          extra={
            <div className="chat-empty-extra">
              {authenticated && chatId ? (
                <div className="chat-suggestion-grid" data-testid="suggestions">
                  {SUGGESTION_CARDS.map((card) => (
                    <button
                      key={card.prompt}
                      type="button"
                      className="chat-suggestion-card"
                      disabled={disabled || busy}
                      onClick={() => onSendPrompt(card.prompt)}
                    >
                      <span className="chat-suggestion-title">
                        <SparklesIcon size={13} />
                        {card.title}
                      </span>
                      <span className="chat-suggestion-sub">{card.subtitle}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          }
        />
      </div>
    </div>
  );
}
