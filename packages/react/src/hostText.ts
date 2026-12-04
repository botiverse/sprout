/**
 * Pure zero-dependency host text sanitization & confirmation-label helpers shared across
 * `/view` and `@sprout/catalog-raft-ui` (zero QuickJS / compiler dependency).
 */
import type { SproutLocale } from "./staticTypes";

export const MAX_HOST_NAME_CHARS = 40;
export const MAX_HOST_VALUE_CHARS = 200;

const FORMAT_OR_INVISIBLE_RE = /\p{Cf}/u;
const COMBINING_MARK_RE = /\p{M}/u;
const SPACE_SEP_RE = /\p{Z}/u;
const VISIBLE_CHAR_RE = /[\p{L}\p{N}\p{P}\p{S}]/u;

function isBlankFillerCodePoint(cp: number): boolean {
  return (
    cp === 0x0009 ||
    cp === 0x000a ||
    cp === 0x000b ||
    cp === 0x000c ||
    cp === 0x000d ||
    cp === 0x0020 ||
    cp === 0x0085 ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    cp === 0xffa0
  );
}

function isStrippedInvisibleCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xffff) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

/**
 * Sanitizes untrusted display text for host chrome:
 * - Decodes UTF-16 surrogate pairs cleanly and drops unpaired surrogates.
 * - Strips all C0/C1 controls, Unicode format characters (`\p{Cf}`), bidi overrides/isolates,
 *   variation selectors, tag characters, object replacement, and noncharacters.
 * - Collapses whitespace and blank fillers (`U+3164`, `U+2800`, `U+115F/1160`, `U+FFA0`, `\p{Z}`).
 * - Limits consecutive combining marks to at most 2 per base character to defeat Zalgo spam.
 * - Caps length by Unicode code points and returns `""` when no visible character remains.
 */
export function sanitizeHostDisplayText(
  raw: string | null | undefined,
  maxChars: number = MAX_HOST_NAME_CHARS,
): string {
  if (typeof raw !== "string" || raw.length === 0 || maxChars <= 0) return "";
  const kept: string[] = [];
  let pendingSpace = false;
  let combiningRun = 0;

  for (let i = 0; i < raw.length; ) {
    const unit = raw.charCodeAt(i);
    let cp: number;
    let step = 1;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((unit - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        step = 2;
      } else {
        i += 1;
        continue; // Drop lone high surrogate
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      i += 1;
      continue; // Drop lone low surrogate
    } else {
      cp = unit;
    }
    i += step;

    if (isBlankFillerCodePoint(cp)) {
      if (kept.length > 0) pendingSpace = true;
      combiningRun = 0;
      continue;
    }

    const ch = step === 2 ? String.fromCodePoint(cp) : String.fromCharCode(cp);
    if (SPACE_SEP_RE.test(ch)) {
      if (kept.length > 0) pendingSpace = true;
      combiningRun = 0;
      continue;
    }
    if (isStrippedInvisibleCodePoint(cp) || FORMAT_OR_INVISIBLE_RE.test(ch)) {
      continue;
    }
    if (COMBINING_MARK_RE.test(ch)) {
      if (kept.length === 0 || pendingSpace || combiningRun >= 2) continue;
      combiningRun++;
      if (kept.length < maxChars) kept.push(ch);
      continue;
    }

    combiningRun = 0;
    if (pendingSpace) {
      if (kept.length >= maxChars) break;
      kept.push(" ");
      pendingSpace = false;
    }
    if (kept.length >= maxChars) break;
    kept.push(ch);
  }

  while (kept.length > 0 && kept[kept.length - 1] === " ") {
    kept.pop();
  }
  const out = kept.join("");
  if (!out || !VISIBLE_CHAR_RE.test(out)) return "";
  return out;
}

/** Host-generated confirmation title (`进入「{stage}」？` / `Move to "{stage}"?`), never card text. */
export function formatStageConfirmTitle(targetStage: string, locale: SproutLocale = "en"): string {
  const stage = sanitizeHostDisplayText(targetStage, MAX_HOST_NAME_CHARS);
  if (locale === "zh") {
    return stage ? `进入「${stage}」？` : "进入下一阶段？";
  }
  return stage ? `Move to "${stage}"?` : "Move to next stage?";
}

/** Host-generated confirmation primary button (`进入「{stage}」` / `Move to "{stage}"`), never card text. */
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
 * Per security review r3 #2 & Kirby msg=59b0aa45: the irreversible-stage confirmation primary
 * button ALWAYS uses host-generated copy (`进入「{stage}」` / `Move to "{stage}"`) so card
 * labels can never visually spoof "Cancel" via Unicode confusables, synonyms, or modifiers.
 */
export function resolveStageActionLabel(
  _rawTriggerLabel: string | null | undefined,
  targetStage: string,
  locale: SproutLocale = "en",
): string {
  return formatStageFallbackAction(targetStage, locale);
}
