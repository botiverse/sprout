/**
 * Zero-QuickJS fallback renderer for Path B cold first paint (>1s skeleton only)
 * and unknown `catalogVersion` downgrade (plain-text fallback + update CTA).
 */
import type { CSSProperties, ReactNode } from "react";
import { SproutFrame } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";
import type { HostStageHeaderBadge, SproutLocale } from "./staticTypes";

export interface SproutFallbackViewProps {
  readonly fallbackText?: string;
  readonly unknownCatalogVersion?: boolean;
  readonly requiredCatalogVersion?: string;
  readonly onUpdateApp?: () => void;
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

export function SproutFallbackView({
  fallbackText,
  unknownCatalogVersion = false,
  requiredCatalogVersion: _requiredCatalogVersion,
  onUpdateApp,
  showSkeleton = false,
  locale = "en",
  footer,
  framed = true,
  ...frameProps
}: SproutFallbackViewProps): ReactNode {
  // Per raft-design#1608: NEVER render untrusted `catalogVersion` strings into host chrome;
  // state only that the app needs an update and offer the update CTA.
  const upgrade = unknownCatalogVersion ? (
    <div data-sprout-unknown-catalog="" role="status">
      <span>
        {locale === "zh"
          ? "这张卡片需要更新 App 才能操作。"
          : "This card requires a newer version of the app to interact."}
      </span>
      {onUpdateApp ? (
        <button type="button" onClick={onUpdateApp}>
          {locale === "zh" ? "更新 App" : "Update App"}
        </button>
      ) : null}
    </div>
  ) : null;

  const content = (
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
  );

  if (!framed) {
    return (
      <>
        {content}
        {upgrade}
        {footer}
        {frameProps.transparency}
      </>
    );
  }

  return (
    <SproutFrame
      {...frameProps}
      footer={
        upgrade || footer ? (
          <>
            {upgrade}
            {footer}
          </>
        ) : undefined
      }
    >
      {content}
    </SproutFrame>
  );
}
