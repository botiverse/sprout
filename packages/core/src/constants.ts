/**
 * Shared single-source-of-truth constants for `@sprout-build/core` across
 * `sandbox/`, `guest/`, `runtime/`, `sanitize/`, `modules/`, and `ax/`.
 */

/** Host-provided global functions/values injected into QuickJS before guest boot. */
export const HOST_BRIDGE_GLOBAL = {
  MEMORY_LIMIT: "__memoryLimit",
  LOG: "__log",
  NOW: "__now",
  ENTER: "__enter",
  REGISTER_ENTRY: "__registerEntry",
  DENIED: "__denied",
  CHAT_DRAFT: "__chatDraft",
  OPEN_LINK: "__openLink",
  HOST_INVOKE: "__hostInvoke",
  END_EVENT: "__endEvent",
  SHARED_OP: "__sharedOp",
} as const;

export type HostBridgeGlobalName = (typeof HOST_BRIDGE_GLOBAL)[keyof typeof HOST_BRIDGE_GLOBAL];

/** Guest-registered entry points invoked privately by the host through QuickJS handles. */
export const GUEST_ENTRY = {
  DESCRIBE_ERROR: "__describeError",
  DEFINE_HOSTS: "__defineHosts",
  SET_IMPORTS_ENABLED: "__setImportsEnabled",
  REGISTER_MODULES: "__registerModules",
  REGISTER_VIRTUAL_MODULES: "__registerVirtualModules",
  SET_CHAT_CONTEXT: "__setChatContext",
  SET_HOST_DATA: "__setHostData",
  SET_MOTION: "__setMotion",
  SET_COLOR_SCHEME: "__setColorScheme",
  SET_SHARED_V2: "__setSharedV2",
  LOAD: "__load",
  RENDER: "__render",
  DISPATCH: "__dispatch",
  SETTLE_INVOKE: "__settleInvoke",
  FLUSH: "__flush",
  TICK: "__tick",
  SCHEDULE: "__schedule",
  UNMOUNT: "__unmount",
} as const;

export type GuestEntryName = (typeof GUEST_ENTRY)[keyof typeof GUEST_ENTRY];

export const GUEST_RUNTIME_FILENAME = "sprout-runtime.js";

export const SANDBOX_INTERRUPT_REASON = {
  CPU: "cpu",
  MEMORY: "memory",
} as const;

export type SandboxInterruptReason =
  (typeof SANDBOX_INTERRUPT_REASON)[keyof typeof SANDBOX_INTERRUPT_REASON];

export const INBOUND_GUEST_DIAG_CODES = [
  "PROP_DROPPED",
  "DUPLICATE_KEY",
  "TREE_LIMIT",
] as const;

export const ALLOWED_INBOUND_GUEST_DIAG_CODE_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(
  INBOUND_GUEST_DIAG_CODES,
);

export const COMPONENT_URL_PROPS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "href",
  "url",
  "to",
  "cite",
]);

export const COMPONENT_IMAGE_PROPS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "src",
  "avatar",
  "avatarSrc",
  "image",
  "imageSrc",
]);
