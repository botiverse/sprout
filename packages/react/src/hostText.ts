/**
 * Pure zero-dependency host text sanitization & confirmation-label helpers shared across
 * `/view` and `@sprout/catalog-raft-ui` (zero QuickJS / compiler dependency).
 */
import type { SproutLocale } from "./staticTypes";

export const MAX_HOST_NAME_CHARS = 40;
export const MAX_STAGE_NAME_CHARS = 48;
export const MAX_HOST_VALUE_CHARS = 200;

const MAX_UNBOUNDED_CHARS = 10_000;
const MAX_COMBINING_MARKS_PER_BASE = 5;

const FORMAT_OR_INVISIBLE_RE = /\p{Cf}/u;
const PRIVATE_OR_UNASSIGNED_RE = /[\p{Co}\p{Cn}]/u;
const COMBINING_MARK_RE = /\p{M}/u;
const SPACING_COMBINING_MARK_RE = /\p{Mc}/u;
const ENCLOSING_MARK_RE = /\p{Me}/u;
const SPACE_SEP_RE = /\p{Z}/u;
const VISIBLE_CHAR_RE = /[\p{L}\p{N}\p{P}\p{S}]/u;
const EXTENDED_PICT_RE = /\p{Extended_Pictographic}/u;
const JOINABLE_BEFORE_RE = /[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F]/u;
const JOINABLE_AFTER_RE = /[\p{L}\p{N}\p{S}\p{Extended_Pictographic}]/u;

function isBlankFillerCodePoint(cp: number): boolean {
  return (
    cp === 0x0020 ||
    (cp >= 0x0009 && cp <= 0x000d) ||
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

function isAlwaysStrippedCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    cp === 0x200b ||
    cp === 0x200e ||
    cp === 0x200f ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    (cp >= 0xfe00 && cp <= 0xfe0e) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xffff) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function isKeycapBase(ch: string): boolean {
  if (ch.length !== 1) return false;
  const c = ch.charCodeAt(0);
  return (c >= 0x30 && c <= 0x39) || c === 0x23 || c === 0x2a;
}

/**
 * Sanitizes untrusted display text for host chrome:
 * - Decodes UTF-16 surrogate pairs cleanly and drops unpaired surrogates.
 * - Strips C0/C1 controls, bidi overrides/isolates, tag characters, noncharacters, PUA/unassigned,
 *   and standalone format characters while preserving legitimate script/emoji sequences:
 *   - `U+200C` (ZWNJ) / `U+200D` (ZWJ) strictly between joinable letters/marks/emoji (Persian, Indic, ZWJ emoji).
 *   - `U+FE0F` (VS16) strictly after `Extended_Pictographic` or before keycap `U+20E3`.
 * - Collapses whitespace and blank fillers (`U+3164`, `U+2800`, `U+115F/1160`, `U+FFA0`, `\p{Z}`).
 * - Limits consecutive nonspacing/enclosing combining marks (`\p{Mn}`/`\p{Me}`, NOT `\p{Mc}`) to at most
 *   5 per base (1 enclosing mark) so Burmese/Tibetan/Hebrew/Thai/Khmer render intact while defeating Zalgo.
 * - Caps length by Unicode code points and returns `""` when no visible character remains.
 */
export function sanitizeHostDisplayText(
  raw: string | null | undefined,
  maxChars: number = MAX_HOST_NAME_CHARS,
): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const limit =
    typeof maxChars === "number"
      ? maxChars === Infinity
        ? MAX_UNBOUNDED_CHARS
        : Number.isFinite(maxChars)
          ? Math.floor(maxChars)
          : 0
      : 0;
  if (limit <= 0) return "";

  const kept: string[] = [];
  let pendingSpace = false;
  let pendingJoiner: "\u200c" | "\u200d" | null = null;
  let combiningRun = 0;
  let enclosingRun = 0;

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

    // Fast numeric paths before allocating strings or running regexes (defeats multi-MB invisible/Zalgo DoS).
    if (isBlankFillerCodePoint(cp)) {
      if (kept.length > 0) pendingSpace = true;
      pendingJoiner = null;
      combiningRun = 0;
      enclosingRun = 0;
      continue;
    }
    if (isAlwaysStrippedCodePoint(cp)) {
      continue;
    }
    if (cp >= 0x0300 && cp <= 0x036f && (kept.length === 0 || pendingSpace || combiningRun >= MAX_COMBINING_MARKS_PER_BASE)) {
      continue;
    }

    // Preserve a single ZWNJ/ZWJ strictly between joinable characters.
    if (cp === 0x200c || cp === 0x200d) {
      if (
        kept.length > 0 &&
        !pendingSpace &&
        pendingJoiner === null &&
        JOINABLE_BEFORE_RE.test(kept[kept.length - 1]!)
      ) {
        pendingJoiner = cp === 0x200c ? "\u200c" : "\u200d";
      }
      continue;
    }

    // Preserve VS16 strictly after Extended_Pictographic or between a keycap base and U+20E3.
    if (cp === 0xfe0f) {
      if (kept.length > 0 && !pendingSpace && pendingJoiner === null && kept.length < limit) {
        const prev = kept[kept.length - 1]!;
        const isPict = EXTENDED_PICT_RE.test(prev);
        const isKeycap = isKeycapBase(prev) && i < raw.length && raw.charCodeAt(i) === 0x20e3;
        if (isPict || isKeycap) {
          kept.push("\ufe0f");
        }
      }
      continue;
    }

    const ch = step === 2 ? String.fromCodePoint(cp) : String.fromCharCode(cp);

    // Fast path for printable ASCII (0x21..0x7E): never space, format, private, or combining mark.
    if (cp >= 0x21 && cp <= 0x7e) {
      combiningRun = 0;
      enclosingRun = 0;
      if (pendingSpace) {
        if (kept.length >= limit) break;
        kept.push(" ");
        pendingSpace = false;
      }
      if (pendingJoiner !== null) {
        if (JOINABLE_AFTER_RE.test(ch) && kept.length + 2 <= limit) {
          kept.push(pendingJoiner);
        }
        pendingJoiner = null;
      }
      if (kept.length >= limit) break;
      kept.push(ch);
      continue;
    }

    if (SPACE_SEP_RE.test(ch)) {
      if (kept.length > 0) pendingSpace = true;
      pendingJoiner = null;
      combiningRun = 0;
      enclosingRun = 0;
      continue;
    }
    if (FORMAT_OR_INVISIBLE_RE.test(ch) || PRIVATE_OR_UNASSIGNED_RE.test(ch)) {
      continue;
    }
    if (COMBINING_MARK_RE.test(ch)) {
      if (kept.length === 0 || pendingSpace) continue;
      if (SPACING_COMBINING_MARK_RE.test(ch)) {
        // Spacing combining marks (`\p{Mc}`, e.g. Burmese/Indic vowel signs) do not stack invisibly.
        pendingJoiner = null;
        if (kept.length < limit) kept.push(ch);
        continue;
      }
      if (ENCLOSING_MARK_RE.test(ch)) {
        if (enclosingRun >= 1 || combiningRun >= MAX_COMBINING_MARKS_PER_BASE) continue;
        enclosingRun++;
        combiningRun++;
        pendingJoiner = null;
        if (kept.length < limit) kept.push(ch);
        continue;
      }
      if (combiningRun >= MAX_COMBINING_MARKS_PER_BASE) continue;
      combiningRun++;
      if (pendingJoiner !== null) {
        if (kept.length + 2 <= limit) {
          kept.push(pendingJoiner);
        }
        pendingJoiner = null;
      }
      if (kept.length < limit) kept.push(ch);
      continue;
    }

    combiningRun = 0;
    enclosingRun = 0;
    if (pendingSpace) {
      if (kept.length >= limit) break;
      kept.push(" ");
      pendingSpace = false;
    }
    if (pendingJoiner !== null) {
      if (JOINABLE_AFTER_RE.test(ch) && kept.length + 2 <= limit) {
        kept.push(pendingJoiner);
      }
      pendingJoiner = null;
    }
    if (kept.length >= limit) break;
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
  const stage = sanitizeHostDisplayText(targetStage, MAX_STAGE_NAME_CHARS);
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
  const stage = sanitizeHostDisplayText(targetStage, MAX_STAGE_NAME_CHARS);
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
