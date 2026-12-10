import type { ReactNode } from "react";
import { Button, Empty } from "@pika-lab/react";
import { DESIGN_SYSTEM_META } from "../hostRegistries";
import type { DesignSystemId } from "../hostRegistries";
import { DS_OPTIONS, SUGGESTION_CARDS } from "./channelConstants";
import { SparklesIcon, SproutIcon } from "./icons";

export interface ChannelEmptyStateProps {
  readonly chatTitle: string;
  readonly authenticated: boolean;
  readonly chatId: string;
  readonly disabled: boolean;
  readonly busy: boolean;
  readonly debugMode: boolean;
  readonly designSystem: DesignSystemId;
  readonly onSendPrompt: (prompt: string) => void;
  readonly onChangeDesignSystem?: (ds: DesignSystemId) => void;
}

export function ChannelEmptyState({
  chatTitle,
  authenticated,
  chatId,
  disabled,
  busy,
  debugMode,
  designSystem,
  onSendPrompt,
  onChangeDesignSystem,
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
              {debugMode && onChangeDesignSystem ? (
                <div className="chat-empty-ds" role="group" aria-label="Host Design System">
                  {DS_OPTIONS.map((id) => (
                    <Button
                      key={id}
                      attrType="button"
                      size="small"
                      type={designSystem === id ? "primary" : "default"}
                      secondary={designSystem !== id}
                      data-testid={`empty-ds-${id}`}
                      onClick={() => onChangeDesignSystem(id)}
                    >
                      {DESIGN_SYSTEM_META[id].label}
                    </Button>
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
