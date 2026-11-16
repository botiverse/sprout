/**
 * Diagnostics: `{ code, phase, message, line?, nodeId? }`. The code list is closed for
 * genui.tree/1; a consumer that meets a code it does not know treats it as RUNTIME_ERROR.
 */
export const DIAGNOSTIC_CODES = [
  // source -> program
  "COMPILE_ERROR",
  // program -> frame (guest)
  "NO_ROOT_COMPONENT",
  "RUNTIME_ERROR",
  "INTERRUPTED",
  "EMPTY_TREE",
  "DUPLICATE_KEY",
  "TIMERS_DROPPED",
  "TIMERS_PAUSED",
  "ENGINE_FAILED",
  // frame -> validated tree (host)
  "UNSUPPORTED_PROTOCOL",
  "INVALID_FRAME",
  "INVALID_NODE",
  "UNKNOWN_COMPONENT",
  "UNSUPPORTED_CAPABILITY",
  "PROP_DROPPED",
  "EVENT_DROPPED",
  "TREE_TOO_DEEP",
  "TREE_TOO_LARGE",
  "MISSING_REFERENCE",
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export const DIAGNOSTIC_PHASES = ["compile", "load", "render", "validate", "event", "timer", "engine"] as const;
export type DiagnosticPhase = (typeof DIAGNOSTIC_PHASES)[number];

export interface Diagnostic {
  code: DiagnosticCode;
  phase: DiagnosticPhase;
  /** English, for a developer or an agent; at most MAX_DIAGNOSTIC_MESSAGE_CHARS. */
  message: string;
  /** 1-based line of the source, when known. */
  line?: number;
  /** `i` of the node it is about, when there is one. */
  nodeId?: string;
}
