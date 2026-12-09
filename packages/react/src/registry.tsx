/**
 * Thin-passthrough component registration, portal theme/motion bridge, and trusted-native
 * `<HostSecretInput>` slot for `@sprout/react/registry` (zero QuickJS imports).
 */
export type { RegistryComponentMetadata, SproutComponentRegistry } from "./staticTypes";
export { SproutPortalContent } from "./registry/portal";
export type { SproutPortalContentProps } from "./registry/portal";
export {
  SproutSecretVaultProvider,
  createSproutSecretVault,
  sealSecretP256Jwe,
  useSproutSecretVault,
} from "./registry/secretVault";
export type {
  SealedSecretEnvelope,
  SecretFieldMeta,
  SproutSecretVault,
  SproutSecretVaultProviderProps,
} from "./registry/secretVault";
export { HOST_SECRET_INPUT_RULES, HostSecretInput } from "./registry/HostSecretInput";
export type { HostSecretInputProps } from "./registry/HostSecretInput";
export {
  createComponentRegistry,
  createHostSecretInputEntry,
  formatRegistrySignatures,
} from "./registry/createRegistry";
export type {
  ComponentRegistration,
  ComponentRegistryConfig,
  RegisteredComponentEntry,
} from "./registry/createRegistry";
