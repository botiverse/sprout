/**
 * Diagnostics: `{ code, phase, message, line?, nodeId? }`. The code list grows: a
 * consumer that meets a code it does not know shows a safe generic text and keeps the
 * code as it is for the report (it does not rename it to a guest RUNTIME_ERROR). A code
 * says what happened; it is not a recovery instruction (what to do next is in the result
 * that carries it: `needsFullSnapshot`, a status).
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
  /** Reference mode: the frame is not based on the frame the host committed last. */
  "FRAME_BASE_MISMATCH",
  /** A quota was exceeded (frame bytes, items, id length, source size ...). */
  "LIMIT_EXCEEDED",
  // source -> surface (session)
  "SOURCE_GAP",
  "SOURCE_CONFLICT",
  "SOURCE_STALE",
  "SOURCE_DIGEST_MISMATCH",
  "SOURCE_DIGEST_UNCHECKED",
  /** The source revision ended WITHOUT its completion (its stream was cancelled or
   *  failed): what is drawn is an unfinished preview, read-only, never the finished
   *  interface. Also: text or a completion that arrives for such a revision afterwards
   *  (it changes nothing; another source needs a new revision). */
  "SOURCE_ABANDONED",
  // surface identity (host)
  "MISSING_SURFACE_ID",
  "DUPLICATE_SURFACE_ID",
  "SURFACE_DISPOSED",
  // events, state, actions (session and the state / action package)
  "STALE_EVENT",
  /** The arguments of an event do not fit the event's schema: the whole dispatch is refused, the guest is not called. */
  "INVALID_EVENT",
  "STALE_RECEIPT",
  "EFFECT_SUPPRESSED",
  "STATE_CONFLICT",
  "STATE_DENIED",
  "STATE_QUEUE_FULL",
  /** A shared-state request got NO answer (a timeout, a lost connection, a 5xx): it is
   *  not known whether it was saved. Its id and body are kept, nothing later is sent,
   *  nothing is reported as saved; the host retries THE SAME request (or asks for its
   *  receipt). Not a failure of the write and not a cancellation. */
  "STATE_UNCERTAIN",
  "LINK_BLOCKED",
  /** A URL the page would fetch (an image, a poster, a media source, a CSS url(), a font)
   *  was not let through: remote resources are denied unless the host's resolver returns
   *  a URL for them. */
  "RESOURCE_BLOCKED",
  "NOT_VISIBLE",
  // modules (ESM loader)
  "MODULE_NOT_READY",
  "MODULE_ASYNC_INIT_UNSUPPORTED",
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export const DIAGNOSTIC_PHASES = ["source", "compile", "load", "render", "validate", "event", "timer", "engine", "state", "action", "module"] as const;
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
  /** The prop of that node it is about, when it is about one field (a controlled value
   *  that refused the frame): for a hint next to the field. */
  field?: string;
  /** Set by the host on what it hands on: "guest" for a diagnostic the guest put in its
   *  frame (a claim of untrusted code: nothing is concluded from it), "host" for what the
   *  validator or the session found. A frame from the guest must not carry it. */
  origin?: "guest" | "host";
  /** Set by the session, only on a diagnostic of a streaming PREVIEW: it comes from
   *  compiling or running the completion of a source that is not a complete program yet
   *  (a prefix that ends inside a statement), so it is expected and says nothing about
   *  the program. A consumer may collapse it while the source streams. Never set on a
   *  diagnostic of a finished source: what is wrong after the finish is never hidden. */
  incomplete?: true;
}
