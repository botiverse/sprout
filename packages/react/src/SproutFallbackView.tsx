/**
 * Zero-QuickJS fallback renderer for Path B cold first paint (>1s skeleton only)
 * and unknown `catalogVersion` downgrade (plain-text fallback + update CTA).
 */
import type { CSSProperties, ReactNode } from "react";
import { compareCatalogVersions } from "@sprout/protocol/vnode";
import type { CatalogVersionComparison } from "@sprout/protocol/vnode";
import { SproutFrame } from "./SproutFrame";
import type { SproutTheme } from "./SproutFrame";
import type { HostStageHeaderBadge, SproutLocale } from "./staticTypes";

export { compareCatalogVersions };
export type { CatalogVersionComparison };

export interface SproutFallbackViewProps {
  readonly fallbackText?: string;
  readonly unknownCatalogVersion?: boolean;
  /** Distinguishes newer (requires app update) vs older/incompatible catalog versions. */
  readonly catalogMismatchKind?: Exclude<CatalogVersionComparison, "match">;
  readonly requiredCatalogVersion?: string;
  readonly onUpdateApp?: () => void;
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
    unknownCatalogVersion = false,
    catalogMismatchKind = "newer",
    onUpdateApp,
    slowPaused = false,
    onRetrySlow,
    showSkeleton = false,
    locale = "en",
    footer,
    framed = true,
  } = props;
  // Per raft-design#1608 & review #9: NEVER render untrusted `catalogVersion` strings into host chrome;
  // only show "Update App" when the declared version is strictly newer than the host catalog.
  const zh = locale === "zh";
  const mismatchCopy =
    catalogMismatchKind === "newer"
      ? zh
        ? "更新 App 后才能使用这张卡片。"
        : "Update the app to use this card."
      : catalogMismatchKind === "older"
        ? zh
          ? "这张卡片的格式过旧，已不再支持。"
          : "This card uses an older format that isn't supported anymore."
        : zh
          ? "当前版本不支持显示这张卡片。"
          : "This card format isn't supported here.";

  const upgrade = unknownCatalogVersion ? (
    <div data-sprout-unknown-catalog={catalogMismatchKind} role="status">
      <span>{mismatchCopy}</span>
      {catalogMismatchKind === "newer" && onUpdateApp ? (
        <button type="button" onClick={onUpdateApp}>
          {zh ? "更新 App" : "Update App"}
        </button>
      ) : null}
    </div>
  ) : slowPaused ? (
    <div data-sprout-slow-fallback="" role="status">
      <span>
        {zh
          ? "这张卡片渲染耗时过长，已暂停显示。"
          : "This card took too long to render and was paused."}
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
        {upgrade}
        {footer}
        {props.transparency}
      </>
    );
  }

  return (
    <SproutFrame
      {...props}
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
