/**
 * Host-owned authoritative UX state helpers & default headless chrome
 * aligned with `raft-design` (`cards-in-messages.md`, Kirby v1).
 */
export {
  formatConflictValue,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState/messages";
export type { RejectMessageContext } from "./hostState/messages";
export { deriveHostTransparency, deriveStageBadge } from "./hostState/transparency";
export type { DeriveTransparencyOptions } from "./hostState/transparency";
export { HOST_TOKEN_CHIP_STYLE } from "./hostState/styles";
export { DefaultInlineConflict, DefaultInlineRemoved } from "./hostState/inlineControls";
export { DefaultHostChrome, buildHostChromeModel } from "./hostState/DefaultHostChrome";
export type { HostChromeModel } from "./hostState/DefaultHostChrome";
