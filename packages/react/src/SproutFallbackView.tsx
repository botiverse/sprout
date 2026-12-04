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
  catalogMismatchKind = "newer",
  requiredCatalogVersion: _requiredCatalogVersion,
  onUpdateApp,
  showSkeleton = false,
  locale = "en",
  footer,
  framed = true,
  ...frameProps
}: SproutFallbackViewProps): ReactNode {
  // Per raft-design#1608 & review #9: NEVER render untrusted `catalogVersion` strings into host chrome;
  // only show "Update App" when the declared version is strictly newer than the host catalog.
  const mismatchCopy =
    catalogMismatchKind === "newer"
      ? locale === "zh"
        ? "这张卡片需要更新 App 才能操作。"
        : "This card requires a newer version of the app to interact."
      : catalogMismatchKind === "older"
        ? locale === "zh"
          ? "这张卡片的格式过旧，已不再支持。"
          : "This card uses an older format that isn't supported anymore."
        : locale === "zh"
          ? "当前版本不支持显示这张卡片。"
          : "This card format isn't supported here.";

  const upgrade = unknownCatalogVersion ? (
    <div data-sprout-unknown-catalog={catalogMismatchKind} role="status">
      <span>{mismatchCopy}</span>
      {catalogMismatchKind === "newer" && onUpdateApp ? (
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
