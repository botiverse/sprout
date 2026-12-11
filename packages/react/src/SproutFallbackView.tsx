/**
 * Zero-QuickJS fallback renderer for Path B cold first paint (>1s skeleton only)
 * and slow-card circuit breaker pauses.
 */
import type { CSSProperties, ReactNode } from "react";
import { SproutFrame } from "./SproutFrame.js";
import type { SproutTheme } from "./SproutFrame.js";
import type { HostStageHeaderBadge, SproutLocale } from "./staticTypes.js";

export interface SproutFallbackViewProps {
  readonly fallbackText?: string;
  /** True when the host slow-card circuit breaker paused rendering of the rich card. */
  readonly slowPaused?: boolean;
  readonly onRetrySlow?: () => void;
  readonly showSkeleton?: boolean;
  readonly locale?: SproutLocale;
  readonly label?: ReactNode;
  readonly stageBadge?: HostStageHeaderBadge | null;
  readonly theme?: SproutTheme | "light" | "dark";
  readonly maxHeight?: string | number;
  readonly reducedMotion?: boolean;
  readonly footer?: ReactNode;
  readonly transparency?: ReactNode;
  readonly framed?: boolean;
  readonly className?: string;
  readonly style?: CSSProperties;
}

export function SproutFallbackView(props: SproutFallbackViewProps): ReactNode {
  const {
    fallbackText,
    slowPaused = false,
    onRetrySlow,
    showSkeleton = false,
    locale = "en",
    footer,
    framed = true,
  } = props;
  const zh = locale === "zh";

  const slowBanner = slowPaused ? (
    <div data-sprout-slow-fallback="" role="status">
      <span>
        {zh
          ? "这张卡片显示得太慢，已暂停。"
          : "This card was too slow to show and has been paused."}
      </span>
      {onRetrySlow ? (
        <button type="button" onClick={onRetrySlow}>
          {zh ? "重试" : "Retry"}
        </button>
      ) : null}
    </div>
  ) : null;

  const content =
    fallbackText || showSkeleton ? (
      <div data-sprout-fallback="">
        {fallbackText ? <p>{fallbackText}</p> : null}
        {showSkeleton ? (
          <div
            data-sprout-skeleton=""
            aria-busy="true"
            style={fallbackText ? { marginTop: 10 } : undefined}
          >
            <div style={{ width: "70%" }} />
            <div style={{ width: "48%" }} />
          </div>
        ) : null}
      </div>
    ) : null;

  if (!framed) {
    return (
      <>
        {content}
        {slowBanner}
        {footer}
        {props.transparency}
      </>
    );
  }

  return (
    <SproutFrame
      {...props}
      footer={
        slowBanner || footer ? (
          <>
            {slowBanner}
            {footer}
          </>
        ) : undefined
      }
    >
      {content}
    </SproutFrame>
  );
}
