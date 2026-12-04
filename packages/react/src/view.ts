/**
 * Lazy-hydrating V2 view entry (`@sprout/react/view`).
 * Imports `@sprout/core` ONLY dynamically on hydration — zero QuickJS WASM in the initial chunk.
 */
export { SproutView } from "./SproutView";
export type { SproutCoreModule, SproutViewHandle, SproutViewProps } from "./SproutView";
export {
  DefaultHostChrome,
  DefaultInlineConflict,
  DefaultInlineRemoved,
  deriveHostTransparency,
  deriveStageBadge,
  formatConflictValue,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState";
export type { DeriveTransparencyOptions, RejectMessageContext } from "./hostState";
export * from "./static";
