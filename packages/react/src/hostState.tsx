/**
 * Host-owned authoritative UX state helpers & default headless chrome
 * aligned with `raft-design` (`cards-in-messages.md`, Kirby v1).
 */
export {
  formatConflictValue,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState/messages.js";
export type { RejectMessageContext } from "./hostState/messages.js";
export { deriveHostTransparency, deriveStageBadge } from "./hostState/transparency.js";
export type { DeriveTransparencyOptions } from "./hostState/transparency.js";
export { HOST_TOKEN_CHIP_STYLE } from "./hostState/styles.js";
export { DefaultInlineConflict, DefaultInlineRemoved } from "./hostState/inlineControls.js";
export { DefaultHostChrome, buildHostChromeModel } from "./hostState/DefaultHostChrome.js";
export type { HostChromeModel } from "./hostState/DefaultHostChrome.js";
