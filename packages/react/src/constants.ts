/**
 * Shared constants, validation regexes, and pure defensive object guards for `@sprout-build/react`.
 */

import type { SproutLocale } from "./staticTypes.js";

export const MAX_PRE_ACTIVATION_QUEUE = 16;
export const MAX_VISIBLE_HOST_ROWS = 3;

export const SAFE_COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
export const SAFE_SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
/**
 * Anchored matcher for Sprout's built-in runtime scope prefixes (`spv2_<n>_` from `allocateScopeId`
 * and `sc_` from `selfCheckSprout`). Applied ONLY to sanitizer-scoped attribute values during
 * pre-hydration tree parity checks — never to body text or arbitrary props.
 */
export const KNOWN_RUNTIME_SCOPE_PREFIX_RE = /^(?:spv2_\d+_|sc_)/;

export const BUILTIN_VIRTUAL_IMPORTS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@sprout/host",
]);

export const INPUT_TAGS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "Input",
  "Textarea",
  "input",
  "textarea",
]);

export const PASSIVE_HOVER_EVENTS: ReadonlySet<string> = /* @__PURE__ */ new Set([
  "pointerMove",
  "mouseMove",
  "pointerEnter",
  "pointerLeave",
  "pointerCancel",
  "mouseEnter",
  "mouseLeave",
]);

export const VIEW_HOST_COPY = {
  updateFailed: (locale: SproutLocale) =>
    locale === "zh" ? "这张卡片暂时无法更新。" : "This card couldn't update right now.",
  cardJustUpdated: (locale: SproutLocale) =>
    locale === "zh" ? "卡片刚刚更新了，请再试一次。" : "This card just updated — please try again.",
  actionFailed: (locale: SproutLocale) =>
    locale === "zh" ? "刚才的操作未能完成。" : "Couldn't complete that action.",
  unavailable: (locale: SproutLocale) =>
    locale === "zh"
      ? "这张互动卡片暂时无法显示。"
      : "This interactive card can't be displayed right now.",
  streamingPreview: (locale: SproutLocale) =>
    locale === "zh" ? "生成预览中…" : "Streaming preview…",
  savingChanges: (locale: SproutLocale) =>
    locale === "zh" ? "有改动正在保存…" : "Saving changes…",
} as const;

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false;
    const p = Object.getPrototypeOf(v);
    return p === Object.prototype || p === null;
  } catch {
    return false;
  }
}

export function safeIsArray(v: unknown): v is readonly unknown[] {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

export function readOwnData(obj: Record<string, unknown>, key: string): unknown {
  try {
    const d = Object.getOwnPropertyDescriptor(obj, key);
    return d && "value" in d ? d.value : undefined;
  } catch {
    return undefined;
  }
}
