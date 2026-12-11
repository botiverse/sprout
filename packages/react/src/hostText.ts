/**
 * Pure zero-dependency host text sanitization & confirmation-label helpers shared across
 * `/view` and host component registries (zero QuickJS / compiler dependency).
 */
import type { SproutLocale } from "./staticTypes.js";

export const MAX_HOST_NAME_CHARS = 40;
export const MAX_HOST_BUTTON_NAME_CHARS = 16;
export const MAX_STAGE_NAME_CHARS = 48;
export const MAX_HOST_VALUE_CHARS = 200;

const GRAPHEME_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (GRAPHEME_SEGMENTER) {
    const out: string[] = [];
    for (const seg of GRAPHEME_SEGMENTER.segment(text)) {
      out.push(seg.segment);
    }
    return out;
  }
  return [...text];
}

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
const EMOJI_MODIFIER_RE = /\p{Emoji_Modifier}/u;
// Scripts that genuinely require U+200C (ZWNJ) or U+200D (ZWJ) for orthography/shaping:
// cursive joining scripts (Arabic, Syriac, N'Ko, Mandaic, Mongolian, Adlam, Hanifi Rohingya, Phags-pa)
// and Indic/Brahmic scripts (Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada,
// Malayalam, Sinhala, Myanmar, Khmer, Tibetan, Thai, Lao, Javanese, Balinese, Sundanese, etc.).
// Latin/Greek/Cyrillic/CJK/etc. are excluded so invisible joiner homographs (e.g. `clo\u200csed`) are stripped.
const JOINER_SCRIPT_RE =
  /[\p{scx=Arabic}\p{scx=Syriac}\p{scx=Nko}\p{scx=Mandaic}\p{scx=Mongolian}\p{scx=Adlam}\p{scx=Hanifi_Rohingya}\p{scx=Phags_Pa}\p{scx=Devanagari}\p{scx=Bengali}\p{scx=Gurmukhi}\p{scx=Gujarati}\p{scx=Oriya}\p{scx=Tamil}\p{scx=Telugu}\p{scx=Kannada}\p{scx=Malayalam}\p{scx=Sinhala}\p{scx=Myanmar}\p{scx=Khmer}\p{scx=Tibetan}\p{scx=Thai}\p{scx=Lao}\p{scx=Javanese}\p{scx=Balinese}\p{scx=Sundanese}\p{scx=Chakma}\p{scx=Grantha}\p{scx=Newa}\p{scx=Sharada}\p{scx=Siddham}\p{scx=Modi}\p{scx=Tirhuta}\p{scx=Kaithi}\p{scx=Saurashtra}\p{scx=Syloti_Nagri}\p{scx=Meetei_Mayek}\p{scx=Limbu}\p{scx=Lepcha}\p{scx=Tai_Tham}]/u;

function isBlankFillerCodePoint(cp: number): boolean {
  return (
    cp === 0x0020 ||
    (cp >= 0x0009 && cp <= 0x000d) ||
    cp === 0x0085 ||
    cp === 0x00a0 ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x2800 ||
    cp === 0x3000 ||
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
    (cp >= 0xe000 && cp <= 0xf8ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0e) ||
    cp === 0xfeff ||
    (cp >= 0xfff9 && cp <= 0xffff) ||
    cp === 0x13430 ||
    (cp >= 0x13431 && cp <= 0x1343f) ||
    cp === 0x16fe4 ||
    (cp >= 0x1bca0 && cp <= 0x1bca3) ||
    cp === 0x1d159 ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0xf0000 && cp <= 0xffffd) ||
    (cp >= 0x100000 && cp <= 0x10fffd)
  );
}

function isKeycapBase(ch: string): boolean {
  if (ch.length !== 1) return false;
  const c = ch.charCodeAt(0);
  return (c >= 0x30 && c <= 0x39) || c === 0x23 || c === 0x2a;
}

function isEmojiZwjPrev(kept: readonly string[]): boolean {
  const prev = kept[kept.length - 1];
  if (!prev) return false;
  if (EXTENDED_PICT_RE.test(prev) || EMOJI_MODIFIER_RE.test(prev)) return true;
  return prev === "\ufe0f" && kept.length >= 2 && EXTENDED_PICT_RE.test(kept[kept.length - 2]!);
}

/**
 * Sanitizes untrusted display text for host chrome:
 * - Decodes UTF-16 surrogate pairs cleanly and drops unpaired surrogates.
 * - Strips C0/C1 controls, bidi overrides/isolates, tag characters, noncharacters, PUA/unassigned,
 *   and standalone format characters while preserving legitimate script/emoji sequences:
 *   - `U+200C` (ZWNJ) / `U+200D` (ZWJ) strictly between characters of scripts that require them
 *     (Arabic/Persian, Syriac, Indic, Sinhala, Myanmar, Khmer, Mongolian, etc.), plus `U+200D`
 *     strictly between emoji sequences (`Extended_Pictographic`). Stripped in Latin/etc.
 *   - `U+FE0F` (VS16) strictly after `Extended_Pictographic` or before keycap `U+20E3`.
 * - Collapses whitespace and blank fillers (`U+3164`, `U+2800`, `U+115F/1160`, `U+FFA0`, `\p{Z}`).
 * - Limits consecutive nonspacing/enclosing combining marks (`\p{Mn}`/`\p{Me}`, NOT `\p{Mc}`) to at most
 *   5 per base (1 enclosing mark) so Burmese/Tibetan/Hebrew/Thai/Khmer render intact while defeating Zalgo.
 * - Caps length by Unicode code points with immediate early exit once the limit is reached, and returns
 *   `""` when no visible character remains.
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
  let pendingJoinerKind: "script" | "emoji" | null = null;
  let combiningRun = 0;
  let enclosingRun = 0;
  // 2-slot cache of recently dropped no-op code points (e.g. capped \p{Mn}/\p{Me} or unassigned floods)
  // so multi-MB single- or alternating-mark payloads skip regex checks in O(1) without losing trailing text.
  let droppedCp1 = -1;
  let droppedCp2 = -1;
  const rememberDropped = (cp: number) => {
    if (cp !== droppedCp1 && cp !== droppedCp2) {
      droppedCp2 = droppedCp1;
      droppedCp1 = cp;
    }
  };
  const resetDroppedCache = () => {
    droppedCp1 = -1;
    droppedCp2 = -1;
  };

  for (let i = 0; i < raw.length && kept.length < limit; ) {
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
    if (cp === droppedCp1 || cp === droppedCp2) {
      continue;
    }
    if (isBlankFillerCodePoint(cp)) {
      if (kept.length > 0) pendingSpace = true;
      pendingJoiner = null;
      pendingJoinerKind = null;
      combiningRun = 0;
      enclosingRun = 0;
      resetDroppedCache();
      continue;
    }
    if (isAlwaysStrippedCodePoint(cp)) {
      continue;
    }
    if (cp >= 0x0300 && cp <= 0x036f && (kept.length === 0 || pendingSpace || combiningRun >= MAX_COMBINING_MARKS_PER_BASE)) {
      continue;
    }

    // Preserve a single ZWNJ/ZWJ strictly inside joiner scripts (letters/nonspacing marks, not \p{Mc}),
    // or ZWJ strictly inside emoji sequences.
    if (cp === 0x200c || cp === 0x200d) {
      if (kept.length > 0 && !pendingSpace && pendingJoiner === null) {
        const prev = kept[kept.length - 1]!;
        if (JOINER_SCRIPT_RE.test(prev) && !SPACING_COMBINING_MARK_RE.test(prev)) {
          pendingJoiner = cp === 0x200c ? "\u200c" : "\u200d";
          pendingJoinerKind = "script";
        } else if (cp === 0x200d && isEmojiZwjPrev(kept)) {
          pendingJoiner = "\u200d";
          pendingJoinerKind = "emoji";
        } else {
          rememberDropped(cp);
        }
      } else {
        rememberDropped(cp);
      }
      continue;
    }

    // Preserve VS16 strictly after Extended_Pictographic or between a keycap base and U+20E3.
    if (cp === 0xfe0f) {
      if (kept.length > 0 && !pendingSpace && pendingJoiner === null) {
        const prev = kept[kept.length - 1]!;
        const isPict = EXTENDED_PICT_RE.test(prev);
        const isKeycap =
          isKeycapBase(prev) &&
          i < raw.length &&
          raw.charCodeAt(i) === 0x20e3 &&
          kept.length + 2 <= limit;
        if (isPict || isKeycap) {
          kept.push("\ufe0f");
          resetDroppedCache();
        } else {
          rememberDropped(cp);
        }
      } else {
        rememberDropped(cp);
      }
      continue;
    }

    const ch = step === 2 ? String.fromCodePoint(cp) : String.fromCharCode(cp);

    // Fast path for printable ASCII (0x21..0x7E): never space, format, private, combining mark, or joiner script/emoji.
    if (cp >= 0x21 && cp <= 0x7e) {
      combiningRun = 0;
      enclosingRun = 0;
      pendingJoiner = null;
      pendingJoinerKind = null;
      resetDroppedCache();
      if (pendingSpace) {
        if (kept.length + 2 > limit) break;
        kept.push(" ");
        pendingSpace = false;
      }
      kept.push(ch);
      continue;
    }

    if (SPACE_SEP_RE.test(ch)) {
      if (kept.length > 0) pendingSpace = true;
      pendingJoiner = null;
      pendingJoinerKind = null;
      combiningRun = 0;
      enclosingRun = 0;
      resetDroppedCache();
      continue;
    }
    if (FORMAT_OR_INVISIBLE_RE.test(ch) || PRIVATE_OR_UNASSIGNED_RE.test(ch)) {
      rememberDropped(cp);
      continue;
    }
    if (COMBINING_MARK_RE.test(ch)) {
      if (kept.length === 0 || pendingSpace) {
        rememberDropped(cp);
        continue;
      }
      if (SPACING_COMBINING_MARK_RE.test(ch)) {
        // Spacing combining marks (`\p{Mc}`, e.g. Burmese/Indic vowel signs) do not stack invisibly.
        pendingJoiner = null;
        pendingJoinerKind = null;
        kept.push(ch);
        resetDroppedCache();
        continue;
      }
      if (ENCLOSING_MARK_RE.test(ch)) {
        if (enclosingRun >= 1 || combiningRun >= MAX_COMBINING_MARKS_PER_BASE) {
          rememberDropped(cp);
          continue;
        }
        enclosingRun++;
        combiningRun++;
        pendingJoiner = null;
        pendingJoinerKind = null;
        kept.push(ch);
        resetDroppedCache();
        continue;
      }
      if (combiningRun >= MAX_COMBINING_MARKS_PER_BASE) {
        rememberDropped(cp);
        continue;
      }
      combiningRun++;
      if (pendingJoiner !== null) {
        if (pendingJoinerKind === "script" && JOINER_SCRIPT_RE.test(ch) && kept.length + 2 <= limit) {
          kept.push(pendingJoiner);
        }
        pendingJoiner = null;
        pendingJoinerKind = null;
      }
      kept.push(ch);
      resetDroppedCache();
      continue;
    }

    combiningRun = 0;
    enclosingRun = 0;
    resetDroppedCache();
    if (pendingSpace) {
      if (kept.length + 2 > limit) break;
      kept.push(" ");
      pendingSpace = false;
    }
    if (pendingJoiner !== null) {
      const allowJoiner =
        pendingJoinerKind === "script"
          ? JOINER_SCRIPT_RE.test(ch)
          : pendingJoinerKind === "emoji"
            ? EXTENDED_PICT_RE.test(ch)
            : false;
      if (allowJoiner && kept.length + 2 <= limit) {
        kept.push(pendingJoiner);
      }
      pendingJoiner = null;
      pendingJoinerKind = null;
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

/**
 * Sanitizes an untrusted host-chrome token (item name, person name, stage name, or remote value)
 * via `sanitizeHostDisplayText` and truncates by BOTH Unicode grapheme clusters (never splitting
 * regional-indicator flags or ZWJ family emoji) AND a bounded code-point cap (`max(2×graphemes, 16)`)
 * so single mega-graphemes (e.g. 600× Hangul Jamo / Thai SARA AM / emoji ZWJ chains) can never blow
 * out host buttons or chrome width. Appends `…` inside the token when truncated. Per `raft-design#1618`,
 * callers render this inside a styled `<bdi>` chip (or clamped `<bdi>` inside buttons) rather than
 * wrapping or stripping quote punctuation.
 */
export function formatHostToken(
  raw: string | null | undefined,
  maxGraphemes: number = MAX_STAGE_NAME_CHARS,
  ellipsis = true,
): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  const limit = Number.isFinite(maxGraphemes) ? Math.floor(maxGraphemes) : 0;
  if (limit <= 0) return "";
  const maxCodePoints = Math.min(MAX_UNBOUNDED_CHARS, Math.max(limit * 2, 16));
  // Scan 2 code points past `maxCodePoints` so pending space/joiner pairs past the cap still register as truncated.
  const clean = sanitizeHostDisplayText(raw, Math.min(MAX_UNBOUNDED_CHARS, maxCodePoints + 2));
  if (!clean) return "";
  const cleanCpLen = [...clean].length;
  const graphemes = splitGraphemes(clean);
  if (graphemes.length <= limit && cleanCpLen <= maxCodePoints) return clean;

  const graphemeBudget = ellipsis && limit > 1 ? limit - 1 : limit;
  const cpBudget = ellipsis && maxCodePoints > 1 ? maxCodePoints - 1 : maxCodePoints;
  const kept: string[] = [];
  let usedCps = 0;
  for (const g of graphemes) {
    if (kept.length >= graphemeBudget) break;
    const gLen = [...g].length;
    if (usedCps + gLen > cpBudget) break;
    kept.push(g);
    usedCps += gLen;
  }

  let head: string;
  if (kept.length > 0) {
    head = kept.join("").trimEnd();
  } else {
    // First grapheme cluster itself exceeded `cpBudget` (e.g. 600× Jamo/SARA AM/ZWJ chain):
    // slice cleanly by code points and trim any dangling joiner or VS16 before appending `…`.
    const slice = [...graphemes[0]!].slice(0, Math.max(1, cpBudget));
    while (
      slice.length > 1 &&
      (slice[slice.length - 1] === "\u200d" ||
        slice[slice.length - 1] === "\u200c" ||
        slice[slice.length - 1] === "\ufe0f")
    ) {
      slice.pop();
    }
    head = slice.join("").trimEnd();
  }
  if (!ellipsis || limit <= 1) return head;
  return head ? `${head}…` : `${[...graphemes[0]!][0]!}…`;
}

/**
 * Legacy helper alias retained for API compatibility; delegates to `formatHostToken`
 * without adding or stripping quote punctuation (boundary is now a styled `<bdi>` chip).
 */
export function quoteHostToken(
  raw: string | null | undefined,
  maxChars: number = MAX_STAGE_NAME_CHARS,
  _locale: SproutLocale = "en",
  ellipsis = true,
): string {
  return formatHostToken(raw, maxChars, ellipsis);
}

/** Host-generated confirmation title (`进入 {stage}？` / `Move to {stage}?`), never card text. */
export function formatStageConfirmTitle(targetStage: string, locale: SproutLocale = "en"): string {
  const stage = formatHostToken(targetStage, MAX_STAGE_NAME_CHARS, true);
  if (locale === "zh") {
    return stage ? `进入 ${stage}？` : "进入下一阶段？";
  }
  return stage ? `Move to ${stage}?` : "Move to next stage?";
}

/** Host-generated confirmation primary button (`进入 {stage}` / `Move to {stage}`), never card text. */
export function formatStageFallbackAction(
  targetStage: string,
  locale: SproutLocale = "en",
): string {
  const stage = formatHostToken(targetStage, MAX_STAGE_NAME_CHARS, true);
  if (locale === "zh") {
    return stage ? `进入 ${stage}` : "进入下一阶段";
  }
  return stage ? `Move to ${stage}` : "Move to next stage";
}

/**
 * Per security review r3 #2 & Kirby msg=59b0aa45: the irreversible-stage confirmation primary
 * button ALWAYS uses host-generated copy (`进入 {stage}` / `Move to {stage}`) so card
 * labels can never visually spoof "Cancel" via Unicode confusables, synonyms, or modifiers.
 */
export function resolveStageActionLabel(
  _rawTriggerLabel: string | null | undefined,
  targetStage: string,
  locale: SproutLocale = "en",
): string {
  return formatStageFallbackAction(targetStage, locale);
}
