/**
 * Core data types and constants for Sprout (zero QuickJS dependencies).
 * Shared by @sprout-build/core, @sprout-build/react, and host catalogs.
 */

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export type DiagnosticCode =
  | "COMPILE_ERROR"
  | "SHARED_SCHEMA_ERROR"
  | "RUNTIME_ERROR"
  | "INTERRUPTED"
  | "DOM_API_UNSUPPORTED"
  | "MODULE_LOAD_ERROR"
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
  line?: number;
  column?: number;
}

export type ResourceKind = "image" | "media" | "embed";

export type ResolveResource = (url: string, kind: ResourceKind) => string | null | undefined;

export const MAX_ATTRIBUTE_TEXT = 8000;
export const MAX_DATA_IMAGE_CHARS = 8000;
export const DEFAULT_MAX_NODES = 2000;
export const DEFAULT_MAX_DEPTH = 32;

export function isSafeHttpUrl(raw: string): boolean {
  if (!raw || raw.length > MAX_ATTRIBUTE_TEXT || /[\s\p{C}]/u.test(raw) || raw.includes("\\")) return false;
  try {
    const parsed = new URL(raw);
    return (parsed.protocol === "https:" || parsed.protocol === "http:") && parsed.username === "" && parsed.password === "";
  } catch {
    return false;
  }
}
