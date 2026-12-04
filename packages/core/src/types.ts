/**
 * Core data types and constants for Sprout (zero QuickJS dependencies).
 * Shared by @sprout/core, @sprout/react, @sprout/react/tree, and host catalogs.
 */

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type StyleObject = Record<string, string | number>;
export type PropValue = string | number | boolean | StyleObject;

export type VElementKind = "component" | "html" | "notice";

export interface VElement {
  /** Stable tree-path id (e.g. "/n:0/r/n:1"). */
  id: string;
  /** "component" = host-registered React component; "html" = safe HTML/SVG tag; "notice" = fallback notice. */
  kind: VElementKind;
  /** Component name (PascalCase) or lowercase HTML/SVG tag. */
  tag: string;
  /** Sanitized props (no functions, no dangerous attributes). */
  props: Record<string, PropValue>;
  /** Event name (e.g. "click", "change") -> sandbox handler id. */
  events?: Record<string, number>;
  /** Child text strings and nested elements. */
  children: VNode[];
}

export type VNode = string | VElement;

export type DiagnosticCode =
  | "COMPILE_ERROR"
  | "SHARED_SCHEMA_ERROR"
  | "RUNTIME_ERROR"
  | "INTERRUPTED"
  | "DECLARATION_AFTER_HEADER"
  | "UNSUPPORTED_COMPONENT"
  | "TAG_BLOCKED"
  | "PROP_DROPPED"
  | "RESOURCE_BLOCKED"
  | "STYLE_DROPPED"
  | "TREE_LIMIT"
  | "ORIGIN_DENIED"
  | "RATE_LIMITED"
  | "DUPLICATE_KEY";

export interface Diagnostic {
  code: DiagnosticCode;
  message: string;
  nodeId?: string;
}

export interface SurfaceFrame {
  revision: number;
  root: VNode[];
  diagnostics?: Diagnostic[];
  stats: {
    nodes: number;
    maxDepth: number;
  };
}

export interface ChatSendPayload {
  text?: string;
  action?: string;
  data?: JsonValue;
}

export type ResourceKind = "image" | "media" | "embed";

export type ResolveResource = (url: string, kind: ResourceKind) => string | null | undefined;

export interface HostCallbacks {
  /** Called by `host.chat.draft(text)` inside a user event handler. */
  onDraft?(text: string): void;
  /** Called by `host.chat.send({ text?, action?, data? })` inside a user event handler. */
  onSend?(payload: ChatSendPayload): void;
  /** Called by `host.openLink(url)` inside a user event handler (URL already verified http/https). */
  onOpenLink?(url: string): void;
  /** Called by `useSharedState` writes inside a user event handler. */
  onSharedStateChange?(state: Record<string, JsonValue>): void;
  /** Called by `console.*` inside the sandbox. */
  onLog?(level: string, message: string): void;
}

export interface EventFields {
  type?: string;
  value?: string;
  checked?: boolean;
  key?: string;
  code?: string;
  clientX?: number;
  clientY?: number;
  offsetX?: number;
  offsetY?: number;
  deltaX?: number;
  deltaY?: number;
  button?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

export type EventArgument = { $event: EventFields };

export const EVENT_FIELD_TYPES: Readonly<Record<keyof EventFields, "string" | "number" | "boolean">> = {
  type: "string",
  value: "string",
  checked: "boolean",
  key: "string",
  code: "string",
  clientX: "number",
  clientY: "number",
  offsetX: "number",
  offsetY: "number",
  deltaX: "number",
  deltaY: "number",
  button: "number",
  shiftKey: "boolean",
  ctrlKey: "boolean",
  altKey: "boolean",
  metaKey: "boolean",
};

export const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area", "br", "col", "hr", "img", "input", "source", "track", "wbr", "param", "keygen",
]);

export const MAX_ATTRIBUTE_TEXT = 8000;
export const MAX_DATA_IMAGE_CHARS = 8000;
export const MAX_CHAT_TEXT_CHARS = 4000;
export const MAX_CHAT_PAYLOAD_CHARS = 16384;
export const MAX_SHARED_STATE_CHARS = 65536;
export const DEFAULT_MAX_NODES = 5000;
export const DEFAULT_MAX_DEPTH = 48;

export function isSafeHttpUrl(raw: string): boolean {
  if (!raw || raw.length > MAX_ATTRIBUTE_TEXT || /[\s\p{C}]/u.test(raw) || raw.includes("\\")) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}
