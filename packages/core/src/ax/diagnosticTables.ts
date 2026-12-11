import type { ComponentRegistryPolicy } from "@sprout-build/protocol";
import type { Diagnostic, DiagnosticCode } from "../types.js";
import type { V2SurfaceFrame } from "../vnodeSanitize.js";

// ---------------------------------------------------------------------------
// 2. Short, Self-Healable Diagnostic Formatter (12 DiagnosticCodes)
// ---------------------------------------------------------------------------

export const DEFAULT_RESUBMIT_HINT = "output the corrected ```sprout component.";

/** Group A codes: the surface did NOT render and MUST be fixed. */
export const BLOCKING_DIAGNOSTIC_CODES: ReadonlySet<DiagnosticCode> = new Set([
  "COMPILE_ERROR",
  "SHARED_SCHEMA_ERROR",
  "RUNTIME_ERROR",
  "INTERRUPTED",
  "DOM_API_UNSUPPORTED",
  "MODULE_LOAD_ERROR",
]);

/** Group B codes indicating broken interactive functionality (host MUST emit `Next:`). */
export const FUNCTIONAL_GROUP_B_CODES: ReadonlySet<DiagnosticCode> = new Set([
  "DECLARATION_AFTER_HEADER",
  "ORIGIN_DENIED",
  "UNSUPPORTED_COMPONENT",
  "TREE_LIMIT",
  "RATE_LIMITED",
]);

/** Group B codes that strip unsafe tags/resources (emit `Next:` when host provides `resubmitHint`). */
export const SECURITY_STRIP_CODES: ReadonlySet<DiagnosticCode> = new Set([
  "TAG_BLOCKED",
  "RESOURCE_BLOCKED",
]);

/** Deterministic severity priority used before applying the 5-item display cap. */
export const DIAGNOSTIC_PRIORITY: Readonly<Record<DiagnosticCode, number>> = {
  COMPILE_ERROR: 0,
  SHARED_SCHEMA_ERROR: 1,
  DOM_API_UNSUPPORTED: 2,
  MODULE_LOAD_ERROR: 3,
  RUNTIME_ERROR: 4,
  INTERRUPTED: 5,
  DECLARATION_AFTER_HEADER: 6,
  ORIGIN_DENIED: 7,
  UNSUPPORTED_COMPONENT: 8,
  TREE_LIMIT: 9,
  RATE_LIMITED: 10,
  TAG_BLOCKED: 11,
  RESOURCE_BLOCKED: 12,
  PROP_DROPPED: 13,
  STYLE_DROPPED: 14,
  DUPLICATE_KEY: 15,
};

export interface DiagnosticErrorInfo {
  code: DiagnosticCode;
  message: string;
  line?: number;
  column?: number;
}

export interface DiagnosticsInput {
  /** Explicit override for whether a surface frame rendered. Inferred from `error`/Group A codes if omitted. */
  rendered?: boolean;
  frame?: V2SurfaceFrame | null;
  error?: DiagnosticErrorInfo;
  diagnostics?: readonly Diagnostic[];
}

export interface FormatDiagnosticsOptions {
  /** Host-registered component names (ONLY printed when `UNSUPPORTED_COMPONENT` occurs). */
  componentNames?: readonly string[];
  /** Optional registered host components map for component-aware suggestions. */
  components?: ComponentRegistryPolicy;
  /** Optional declared shared-state keys for `useShared("typo")` suggestions. */
  sharedNames?: readonly string[];
  /**
   * Optional original TSX/JSX source text. When supplied, diagnostics with exact compiler line
   * numbers or a unique deterministic match in source include `line N[:C]:` and a compact
   * `  N | <code>` excerpt (unless `includeSourceSnippets` is false). Multi-match heuristic hits
   * report candidate lines (`lines N, M:`) without an excerpt to avoid misleading guesses.
   */
  source?: string;
  /** Include a compact `  N | <code>` source excerpt when `source` and an exact/unique line are available. Default: true. */
  includeSourceSnippets?: boolean;
  /**
   * Optional reference pointer appended once (`Reference: <docsHint>`) when allowlist/schema/catalog
   * rules reject something.
   *
   * MUST be something the reading agent can actually open or execute (e.g., an accessible URL or
   * host CLI command such as `raft manual get sprout`), NOT a repo-local relative file path like
   * `docs/allowlist.md` that remote/hosted agents cannot read.
   */
  docsHint?: string;
  /** Host-supplied next step for submitting the fix (e.g. CLI edit command or sprout fence). */
  resubmitHint?: string;
  /** If true, emit `Next:` even when only minor notices (`DUPLICATE_KEY`/`STYLE_DROPPED`/`PROP_DROPPED`) exist. */
  alwaysIncludeNext?: boolean;
  /** Max deduplicated diagnostics shown before `... (N more not shown)`. Default: 5. */
  maxItems?: number;
  /** Fallback CPU budget (ms) if `INTERRUPTED` message omits it. Default: 50. */
  budgetMs?: number;
  /** Fallback node limit if `TREE_LIMIT` message omits it. Default: DEFAULT_MAX_NODES. */
  maxNodes?: number;
  /** Fallback depth limit if `TREE_LIMIT` message omits it. Default: DEFAULT_MAX_DEPTH. */
  maxDepth?: number;
  /** Fallback sends/min limit if `RATE_LIMITED` message omits it. Default: 6. */
  maxSendsPerMinute?: number;
}

export function requiresDiagnosticAction(codes: readonly DiagnosticCode[]): boolean {
  return codes.some((c) => BLOCKING_DIAGNOSTIC_CODES.has(c) || FUNCTIONAL_GROUP_B_CODES.has(c));
}

/** Matches ASCII & Unicode line/paragraph/record separators that models or renderers may treat as line breaks. */
// oxlint-disable-next-line eslint/no-control-regex -- Intentional security neutralization of ASCII/Unicode line breaks.
const LINE_BREAK_RE = /[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]+/g;
// oxlint-disable-next-line eslint/no-control-regex -- Intentional split on any ASCII/Unicode line break.
const FIRST_LINE_SPLIT_RE = /[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]/;
// oxlint-disable-next-line eslint/no-control-regex -- Intentional escaping of ASCII control line breaks.
const ASCII_CTRL_BREAK_RE = /[\r\n\v\f\x1c-\x1e]/g;

export function singleLine(text: string): string {
  return text.replace(LINE_BREAK_RE, " ").replace(/\s+/g, " ").trim();
}

export function escapeUnicodeLineBreaks(serialized: string): string {
  return serialized
    .replace(/\u0085/g, "\\u0085")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
    .replace(ASCII_CTRL_BREAK_RE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function safeJsonStringify(value: unknown): string {
  return escapeUnicodeLineBreaks(JSON.stringify(value));
}

export function firstLineOf(text: string): string {
  const first = text.split(FIRST_LINE_SPLIT_RE, 1)[0] ?? "";
  return first.trim();
}

export type DiagnosticLocation =
  | { readonly kind: "none" }
  | { readonly kind: "exact"; readonly line: number; readonly column?: number }
  | { readonly kind: "multiple"; readonly lines: readonly number[] };

export function formatLocation(loc: DiagnosticLocation): string {
  if (loc.kind === "exact") {
    if (typeof loc.column === "number" && Number.isFinite(loc.column) && loc.column >= 1) {
      return ` line ${loc.line}:${loc.column}:`;
    }
    return ` line ${loc.line}:`;
  }
  if (loc.kind === "multiple") {
    return ` lines ${loc.lines.join(", ")}:`;
  }
  return "";
}

export function locationSortLine(loc: DiagnosticLocation): number {
  if (loc.kind === "exact") return loc.line;
  if (loc.kind === "multiple") return loc.lines[0] ?? Number.POSITIVE_INFINITY;
  return Number.POSITIVE_INFINITY;
}

export function locationSortCol(loc: DiagnosticLocation): number {
  if (loc.kind === "exact" && typeof loc.column === "number" && Number.isFinite(loc.column)) {
    return loc.column;
  }
  return Number.POSITIVE_INFINITY;
}

export const SCHEMA_STATE_KINDS = ["field", "perUser", "set", "list", "counter", "stage"] as const;
export const SCHEMA_WRITE_RULES = ["author", "channelMembers", "agent"] as const;
export const SCHEMA_READ_RULES = ["all", "own", "author", "afterClose"] as const;
export const SCHEMA_KEY_ALIASES: Readonly<Record<string, string>> = {
  initialvalue: "initial",
  defaultvalue: "initial",
  default: "initial",
  type: "kind",
  permissions: "write",
  writers: "write",
  visibility: "read",
  readers: "read",
  maxitems: "max",
  limit: "max",
  maxvalue: "max",
  minvalue: "min",
  transitions: "advance",
  transition: "advance",
  locked: "locks",
};

export const SCHEMA_WRITE_ALIASES: Readonly<Record<string, string>> = {
  members: "channelMembers",
  channel: "channelMembers",
  everyone: "channelMembers",
  all: "channelMembers",
  anyone: "channelMembers",
  public: "channelMembers",
  creator: "author",
  owner: "author",
};

export const SCHEMA_READ_ALIASES: Readonly<Record<string, string>> = {
  everyone: "all",
  public: "all",
  channel: "all",
  channelmembers: "all",
  self: "own",
  mine: "own",
  private: "own",
  creator: "author",
  owner: "author",
};

export const SCHEMA_WAKE_KEYS = ["on", "state", "to", "op"] as const;
export const SCHEMA_VALUE_SPEC_KEYS = [
  "type",
  "enum",
  "minLength",
  "maxLength",
  "min",
  "max",
  "integer",
  "optional",
] as const;
export const SCHEMA_ALL_STATE_KEYS = [
  "kind",
  "value",
  "initial",
  "write",
  "read",
  "conflictMode",
  "aggregate",
  "entries",
  "anonymous",
  "max",
  "min",
  "item",
  "order",
  "itemWrite",
  "stages",
  "advance",
  "locks",
  "successStages",
] as const;

export const COMMON_REACT_EVENTS = [
  "onClick",
  "onChange",
  "onInput",
  "onSubmit",
  "onKeyDown",
  "onKeyUp",
  "onFocus",
  "onBlur",
  "onValueChange",
  "onCheckedChange",
] as const;

export const JSX_EVENT_ATTR_ALIASES: Readonly<Record<string, string>> = {
  onclick: "onClick",
  onchange: "onChange",
  oninput: "onInput",
  onsubmit: "onSubmit",
  onkeydown: "onKeyDown",
  onkeyup: "onKeyUp",
  onfocus: "onFocus",
  onblur: "onBlur",
  ondblclick: "onDoubleClick",
  onmousedown: "onMouseDown",
  onmouseup: "onMouseUp",
  onmouseenter: "onMouseEnter",
  onmouseleave: "onMouseLeave",
};

export const JSX_HTML_ATTR_ALIASES: Readonly<Record<string, string>> = {
  class: "className",
  for: "htmlFor",
  tabindex: "tabIndex",
  readonly: "readOnly",
  maxlength: "maxLength",
  minlength: "minLength",
  colspan: "colSpan",
  rowspan: "rowSpan",
  autocomplete: "autoComplete",
  inputmode: "inputMode",
  novalidate: "noValidate",
  datetime: "dateTime",
  defaultvalue: "defaultValue",
  defaultchecked: "defaultChecked",
};

export const JSX_SVG_PROP_ALIASES: Readonly<Record<string, string>> = {
  class: "className",
  "stroke-width": "strokeWidth",
  "stroke-linecap": "strokeLinecap",
  "stroke-linejoin": "strokeLinejoin",
  "fill-opacity": "fillOpacity",
  "stroke-opacity": "strokeOpacity",
  "fill-rule": "fillRule",
  "clip-rule": "clipRule",
  "clip-path": "clipPath",
  "start-offset": "startOffset",
  "text-anchor": "textAnchor",
  "dominant-baseline": "dominantBaseline",
  "font-size": "fontSize",
  "font-weight": "fontWeight",
  "font-family": "fontFamily",
  "font-style": "fontStyle",
  "letter-spacing": "letterSpacing",
  "stop-color": "stopColor",
  "stop-opacity": "stopOpacity",
  "gradient-units": "gradientUnits",
  "preserve-aspect-ratio": "preserveAspectRatio",
  viewbox: "viewBox",
  "xlink:href": "href",
};

/** Cap on distinct diagnostics fully formatted during deduplication (overflow is counted in `N more`). */
export const MAX_FORMAT_DIAGNOSTICS = 64;
/** Cap on heuristic source-line scans per `formatDiagnosticsForAgent` call. */
export const MAX_SOURCE_LOCATE_DIAGNOSTICS = 32;
/** Max candidate lines shown for ambiguous heuristic hits (`lines 7, 12:`); more than this omits line numbers. */
export const MAX_REPORTED_MATCH_LINES = 4;

export const DOCS_HINT_CODES: ReadonlySet<DiagnosticCode> = new Set([
  "SHARED_SCHEMA_ERROR",
  "DECLARATION_AFTER_HEADER",
  "UNSUPPORTED_COMPONENT",
  "TAG_BLOCKED",
  "PROP_DROPPED",
  "STYLE_DROPPED",
  "RESOURCE_BLOCKED",
]);

function damerauLevenshtein(a: string, b: string, limit: number): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > limit) return limit + 1;
  if (m === 0) return n;
  if (n === 0) return m;

  const d: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) d[i]![0] = i;
  for (let j = 0; j <= n; j++) d[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    let rowMin = limit + 1;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        d[i - 1]![j]! + 1,
        d[i]![j - 1]! + 1,
        d[i - 1]![j - 1]! + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, d[i - 2]![j - 2]! + 1);
      }
      d[i]![j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > limit) return limit + 1;
  }
  return d[m]![n]!;
}

/**
 * Deterministic typo suggester using Damerau-Levenshtein distance (adjacent transposition = 1).
 * Returns `null` when no candidate is close enough, preventing noisy/misleading guesses.
 */
export function suggestClosest(
  input: string,
  candidates: Iterable<string>,
  maxDistance = 2,
): string | null {
  const raw = input.trim();
  if (raw.length < 2 || raw.length > 48) return null;
  const lower = raw.toLowerCase();
  const limit = raw.length <= 3 ? 1 : Math.min(maxDistance, Math.floor(raw.length / 2));

  let best: string | null = null;
  let bestDist = limit + 1;
  let bestCasePenalty = 2;

  for (const cand of candidates) {
    if (!cand || cand === raw || cand.length > 48) continue;
    const candLower = cand.toLowerCase();
    const dist = candLower === lower ? 0 : damerauLevenshtein(lower, candLower, limit);
    if (dist > limit) continue;
    const casePenalty = cand[0] === raw[0] ? 0 : 1;
    if (
      dist < bestDist ||
      (dist === bestDist && casePenalty < bestCasePenalty) ||
      (dist === bestDist && casePenalty === bestCasePenalty && best !== null && candLower < best.toLowerCase())
    ) {
      best = cand;
      bestDist = dist;
      bestCasePenalty = casePenalty;
    }
  }
  return best;
}


export interface RawDiagEntry {
  code: DiagnosticCode;
  message: string;
  line?: number;
  column?: number;
}

export function extractExplicitLineCol(entry: RawDiagEntry): { line?: number; column?: number } {
  let line = entry.line;
  let column = entry.column;
  if (entry.code === "COMPILE_ERROR" && (line === undefined || column === undefined)) {
    const posMatch = /\s*\((\d+):(\d+)\)\s*$/.exec(firstLineOf(entry.message));
    if (posMatch) {
      if (line === undefined) line = Number(posMatch[1]);
      if (column === undefined) column = Number(posMatch[2]);
    }
  }
  return {
    line: typeof line === "number" && Number.isFinite(line) && line >= 1 ? line : undefined,
    column: typeof column === "number" && Number.isFinite(column) && column >= 1 ? column : undefined,
  };
}
