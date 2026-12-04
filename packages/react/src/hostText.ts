/**
 * Pure zero-dependency host text & catalog-version helpers shared across `/static`, `/view`,
 * and `@sprout/catalog-raft-ui` (keeps `@sprout/react/static` free of QuickJS and host chrome).
 */
import type { SproutLocale } from "./staticTypes";

export const MAX_HOST_NAME_CHARS = 40;
export const MAX_HOST_VALUE_CHARS = 200;
export const MAX_STAGE_BUTTON_CHARS = 20;

const EDGE_PUNCT_RE = /^[\s!?.。？！…,:;'"“”‘’「」『』()（）[\]【】<>→←\-–—·•]+|[\s!?.。？！…,:;'"“”‘’「」『』()（）[\]【】<>→←\-–—·•]+$/g;

function isUnsafeHostCharCode(code: number): boolean {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

function stripUnsafeHostChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (isUnsafeHostCharCode(code)) {
      if (code === 0x09 || code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029) {
        out += " ";
      }
      continue;
    }
    out += raw.charAt(i);
  }
  return out.replace(/\s+/g, " ").trim();
}

const RESERVED_HOST_ACTION_WORDS = new Set([
  "cancel",
  "undo",
  "retry",
  "confirm",
  "ok",
  "dismiss",
  "keep mine",
  "use mine",
  "use theirs",
  "use the new one",
  "取消",
  "撤销",
  "重试",
  "确定",
  "确认",
  "用我的",
  "用新的",
]);

function truncateCodePoints(str: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (str.length <= maxChars) return str;
  const cps = Array.from(str);
  return cps.length <= maxChars ? str : cps.slice(0, maxChars).join("");
}

/** Strips bidi overrides, zero-width and control characters, collapses whitespace, and caps length. */
export function sanitizeHostDisplayText(
  raw: string | null | undefined,
  maxChars: number = MAX_HOST_NAME_CHARS,
): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const cleaned = stripUnsafeHostChars(raw);
  return cleaned ? truncateCodePoints(cleaned, maxChars) : "";
}

/** Host-generated confirmation title (`进入「{stage}」？` / `Move to "{stage}"?`), never card text. */
export function formatStageConfirmTitle(targetStage: string, locale: SproutLocale = "en"): string {
  const stage = sanitizeHostDisplayText(targetStage, MAX_HOST_NAME_CHARS);
  if (locale === "zh") {
    return stage ? `进入「${stage}」？` : "进入下一阶段？";
  }
  return stage ? `Move to "${stage}"?` : "Move to next stage?";
}

/** Host-generated fallback primary button label (`进入「{stage}」` / `Move to "{stage}"`). */
export function formatStageFallbackAction(
  targetStage: string,
  locale: SproutLocale = "en",
): string {
  const stage = sanitizeHostDisplayText(targetStage, MAX_HOST_NAME_CHARS);
  if (locale === "zh") {
    return stage ? `进入「${stage}」` : "进入下一阶段";
  }
  return stage ? `Move to "${stage}"` : "Move to next stage";
}

/**
 * Resolves the irreversible-stage confirmation primary button label:
 * uses the card's trigger label after stripping control/bidi/zero-width chars ONLY when it is
 * non-empty, <= 20 chars, and does not collide with reserved host UI words (Cancel / Undo / Retry / Confirm / 确定 / 取消 / 撤销 / 重试).
 */
export function resolveStageActionLabel(
  rawTriggerLabel: string | null | undefined,
  targetStage: string,
  locale: SproutLocale = "en",
): string {
  const fallback = formatStageFallbackAction(targetStage, locale);
  if (typeof rawTriggerLabel !== "string") return fallback;
  // Any bidi override/isolate in a card button label indicates visual spoofing; always use host label.
  for (let i = 0; i < rawTriggerLabel.length; i++) {
    const code = rawTriggerLabel.charCodeAt(i);
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      return fallback;
    }
  }
  const cleaned = stripUnsafeHostChars(rawTriggerLabel);
  if (!cleaned) return fallback;
  if (Array.from(cleaned).length > MAX_STAGE_BUTTON_CHARS) return fallback;
  const normalized = cleaned.replace(EDGE_PUNCT_RE, "").toLowerCase();
  if (!normalized || RESERVED_HOST_ACTION_WORDS.has(normalized)) return fallback;
  return cleaned;
}
