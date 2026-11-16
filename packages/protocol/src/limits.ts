/**
 * Limits of the protocol, as named constants. A limit on a string counts Unicode code
 * points (not UTF-16 units, not bytes); a limit in bytes counts UTF-8 bytes. Numbers that
 * are identities (revisions, epochs, part ids) are exact integers in
 * 0..Number.MAX_SAFE_INTEGER; NaN, Infinity and fractions are refused, never rounded.
 * The numbers are the prototype's
 * (slock 64956a559d) unless a comment says otherwise. `schema/genui.limits.v1.json` holds
 * the same numbers for implementations in other languages; tests/protocol.test.ts keeps
 * the two equal.
 */

/** Host side: nodes of one frame (text nodes are not counted). Over it the tree is one notice. */
export const MAX_NODES = 5000;
/** Host side: items of one frame: nodes AND text items, references expanded. Over it the
 *  tree is one notice (nothing is cut silently). A host may set a lower number. */
export const MAX_ITEMS = 5000;
/** Host side: UTF-8 bytes of a frame's JSON text, checked before it is parsed. */
export const MAX_FRAME_BYTES = 1048576;
/** Host side: nesting of nodes; the items of `root` are level 1. As in the prototype, a
 *  children array of a node at level 40 is already too deep, even an empty one. */
export const MAX_DEPTH = 40;
/** Guest side hard stops; the host enforces the lower limits above. */
export const GUEST_MAX_NODES = 20000;
export const GUEST_MAX_DEPTH = 120;
/** Render passes of one frame (state set while rendering or by an effect). */
export const MAX_RENDER_PASSES = 10;

/** Unicode code points a node id may have. An id is never cut: a frame with a longer one
 *  is refused as a whole (LIMIT_EXCEEDED). */
export const MAX_NODE_ID_CHARS = 1000;
/** Property names that are never taken from a guest or a receipt as keys of an object
 *  (props, style properties, events, shared-state keys). */
export const RESERVED_KEYS: readonly string[] = ["__proto__", "constructor", "prototype"];
/** Characters of an unknown name repeated in a notice or a diagnostic. */
export const MAX_NAME_CHARS = 60;
/** Characters of a diagnostic message (the prototype showed the first line, 300 characters). */
export const MAX_DIAGNOSTIC_MESSAGE_CHARS = 300;
/** Diagnostics one validated frame carries; the rest is only counted (new in this step). */
export const MAX_DIAGNOSTICS = 32;
/** Diagnostics the guest puts in one frame (new in this step). */
export const MAX_GUEST_DIAGNOSTICS = 8;

/** Catalog prop kinds. */
export const DEFAULT_STRING_CHARS = 500;
export const MAX_URL_CHARS = 2000;
export const MAX_PAINT_CHARS = 80;
export const MAX_LENGTH_CHARS = 20;
export const MAX_COORDINATE = 100000;
/** portable-primitives/1: the largest box length, text size or (absolute) SVG coordinate. */
export const MAX_BOX_LENGTH = 1000000;
/** portable-primitives/1: code points of `ariaLabel`; a longer one is dropped, not cut. */
export const MAX_ARIA_LABEL_CHARS = 200;
/** portable-primitives/1: code points of a path's `d`; a longer one is dropped, not cut. */
export const MAX_PATH_CHARS = 4000;
export const MAX_ID_CHARS = 41;
export const MAX_TRANSFORM_CHARS = 400;
export const MAX_TRANSFORM_FUNCTIONS = 8;
/** `ariaLabel` of an svg root, taken from its <title>. */
export const MAX_TITLE_CHARS = 200;

/** Characters of a `data:image/` URL in an attribute that loads a resource: the one kind
 *  of resource URL that needs no resolver (it fetches nothing). A longer one is blocked. */
export const MAX_DATA_IMAGE_CHARS = 8000;

/** Open mode (web HTML / CSS extension). */
export const MAX_TAG_CHARS = 40;
export const MAX_ATTRIBUTE_TEXT = 8000;
export const MAX_STYLE_PROPERTIES = 200;
export const MAX_STYLE_VALUE_CHARS = 2000;
export const MAX_STYLE_TEXT = 20000;

/** Handler arguments, host to guest. A text over a limit refuses the whole call (INVALID_EVENT): it is never cut. */
export const MAX_EVENT_FIELDS = 24;
/** Code points of `value` and of a "string" event's argument. */
export const MAX_EVENT_STRING_CHARS = 4000;
/** Code points of `type`, `key` and `code`. */
export const MAX_EVENT_NAME_CHARS = 64;

/** Guest: timers, shared state, log lines, host function arguments. */
export const MIN_TIMER_DELAY_MS = 4;
export const MAX_TIMERS = 64;
export const MAX_SHARED_STATE_CHARS = 65536;
export const MAX_LOG_CHARS = 2000;
export const MAX_HOST_ARGUMENT_CHARS = 4000;

/** Every limit by name, as `schema/genui.limits.v1.json` lists them. */
export const LIMITS = {
  MAX_NODES, MAX_ITEMS, MAX_FRAME_BYTES, MAX_DEPTH, GUEST_MAX_NODES, GUEST_MAX_DEPTH, MAX_RENDER_PASSES,
  MAX_NODE_ID_CHARS, MAX_NAME_CHARS, MAX_DIAGNOSTIC_MESSAGE_CHARS, MAX_DIAGNOSTICS, MAX_GUEST_DIAGNOSTICS,
  DEFAULT_STRING_CHARS, MAX_URL_CHARS, MAX_PAINT_CHARS, MAX_LENGTH_CHARS, MAX_COORDINATE, MAX_BOX_LENGTH, MAX_ARIA_LABEL_CHARS, MAX_PATH_CHARS, MAX_ID_CHARS,
  MAX_TRANSFORM_CHARS, MAX_TRANSFORM_FUNCTIONS, MAX_TITLE_CHARS, MAX_DATA_IMAGE_CHARS,
  MAX_TAG_CHARS, MAX_ATTRIBUTE_TEXT, MAX_STYLE_PROPERTIES, MAX_STYLE_VALUE_CHARS, MAX_STYLE_TEXT,
  MAX_EVENT_FIELDS, MAX_EVENT_STRING_CHARS, MAX_EVENT_NAME_CHARS,
  MIN_TIMER_DELAY_MS, MAX_TIMERS, MAX_SHARED_STATE_CHARS, MAX_LOG_CHARS, MAX_HOST_ARGUMENT_CHARS,
} as const;
