/**
 * Lazy-hydrating V2 view entry (`@sprout-build/react/view`).
 * Imports `@sprout-build/core` ONLY dynamically on hydration — zero QuickJS WASM in the initial chunk.
 */
export { SproutView } from "./SproutView.js";
export type { SproutCoreModule, SproutViewHandle, SproutViewProps } from "./SproutView.js";
export {
  SPROUT_ID_ATTR,
  SPROUT_NODE_ATTR,
  findSproutElement,
  findSproutNode,
  fromDomId,
  getSproutAuthorId,
  getSproutNodeId,
  toDomId,
} from "./domIds.js";
export {
  DefaultHostChrome,
  DefaultInlineConflict,
  DefaultInlineRemoved,
  buildHostChromeModel,
  deriveHostTransparency,
  deriveStageBadge,
  formatConflictValue,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState.js";
export type {
  DeriveTransparencyOptions,
  HostChromeModel,
  RejectMessageContext,
} from "./hostState.js";
export {
  HOST_SECRET_INPUT_RULES,
  HostSecretInput,
  SproutPortalContent,
  SproutSecretVaultProvider,
  createComponentRegistry,
  createHostSecretInputEntry,
  createSproutSecretVault,
  formatRegistrySignatures,
  sealSecretP256Jwe,
  useSproutSecretVault,
} from "./registry.js";
export type {
  ComponentRegistration,
  ComponentRegistryConfig,
  HostSecretInputProps,
  RegisteredComponentEntry,
  SealedSecretEnvelope,
  SecretFieldMeta,
  SproutPortalContentProps,
  SproutSecretVault,
  SproutSecretVaultProviderProps,
} from "./registry.js";
export * from "./static.js";
