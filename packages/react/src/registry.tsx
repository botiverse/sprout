/**
 * Thin-passthrough component registration, portal theme/motion bridge, and trusted-native
 * `<HostSecretInput>` slot for `@sprout-build/react/registry` (zero QuickJS imports).
 */
export type { RegistryComponentMetadata, SproutComponentRegistry } from "./staticTypes.js";
export { SproutPortalContent } from "./registry/portal.js";
export type { SproutPortalContentProps } from "./registry/portal.js";
export {
  SproutSecretVaultProvider,
  createSproutSecretVault,
  sealSecretP256Jwe,
  useSproutSecretVault,
} from "./registry/secretVault.js";
export type {
  SealedSecretEnvelope,
  SecretFieldMeta,
  SproutSecretVault,
  SproutSecretVaultProviderProps,
} from "./registry/secretVault.js";
export { HOST_SECRET_INPUT_RULES, HostSecretInput } from "./registry/HostSecretInput.js";
export type { HostSecretInputProps } from "./registry/HostSecretInput.js";
export {
  createComponentRegistry,
  createHostSecretInputEntry,
  formatRegistrySignatures,
} from "./registry/createRegistry.js";
export type {
  ComponentRegistration,
  ComponentRegistryConfig,
  RegisteredComponentEntry,
} from "./registry/createRegistry.js";
