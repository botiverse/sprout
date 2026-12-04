/**
 * Lazy-hydrating V2 view entry (`@sprout/react/view`).
 * Imports `@sprout/core` ONLY dynamically on hydration — zero QuickJS WASM in the initial chunk.
 */
export { SproutView } from "./SproutView";
export type { SproutCoreModule, SproutViewHandle, SproutViewProps } from "./SproutView";
export {
  DefaultHostChrome,
  deriveHostTransparency,
  deriveStageBadge,
  formatConflictValue,
  formatRejectCodeMessage,
  formatTransportErrorMessage,
} from "./hostState";
export type { DeriveTransparencyOptions } from "./hostState";
export * from "./static";
