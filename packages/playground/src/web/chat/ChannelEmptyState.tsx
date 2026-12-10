import type { ReactNode } from "react";
import { Empty } from "@pika-lab/react";
import { SUGGESTION_CARDS } from "./channelConstants";
import type { SuggestionIconKind } from "./channelConstants";
import {
  CanvasIcon,
  ChartIcon,
  DiagramIcon,
  MathIcon,
  PackageIcon,
  PollIcon,
  SproutIcon,
} from "./icons";

function renderSuggestionIcon(kind: SuggestionIconKind): ReactNode {
  switch (kind) {
    case "chart":
      return <ChartIcon size={14} />;
    case "canvas":
      return <CanvasIcon size={14} />;
    case "diagram":
      return <DiagramIcon size={14} />;
    case "package":
      return <PackageIcon size={14} />;
    case "poll":
      return <PollIcon size={14} />;
    case "math":
      return <MathIcon size={14} />;
  }
}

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
              <SproutIcon size={24} />
            </div>
          }
          title={chatTitle !== "New chat" ? chatTitle : "What should we build?"}
          description="Describe an interactive tool, diagram, poll, or dashboard to render it live in this chat."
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
                        {renderSuggestionIcon(card.icon)}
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
