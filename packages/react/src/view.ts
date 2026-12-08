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
  buildHostChromeModel,
  deriveHostTransparency,
  deriveStageBadge,
  formatConflictValue,
  formatRejectCodeMessage,
  formatStageConsequence,
  formatTransportErrorMessage,
} from "./hostState";
export type {
  DeriveTransparencyOptions,
  HostChromeModel,
  RejectMessageContext,
} from "./hostState";
export {
  HOST_SECRET_INPUT_POLICY,
  HostSecretInput,
  SproutPortalContent,
  SproutSecretVaultProvider,
  createComponentRegistry,
  createHostSecretInputEntry,
  createSproutSecretVault,
  formatRegistrySignatures,
  sealSecretP256Jwe,
  useSproutSecretVault,
} from "./registry";
export type {
  ComponentRegistration,
  ComponentRegistryConfig,
  HostSecretInputProps,
  RegisteredComponentEntry,
  RegistryComponentMetadata,
  SealedSecretEnvelope,
  SecretFieldMeta,
  SproutComponentRegistry,
  SproutPortalContentProps,
  SproutSecretVault,
  SproutSecretVaultProviderProps,
} from "./registry";
export * from "./static";
