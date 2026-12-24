import { scopeElementId } from "@sprout-build/protocol";
import type {
  ComponentRegistryPolicy,
  VNode as ProtocolVNode,
} from "@sprout-build/protocol";
import type { ResourcePolicy } from "../resources.js";
import type { Diagnostic, ResolveResource } from "../types.js";

export const PASCAL_TAG_RE = /^[A-Z][A-Za-z0-9]{0,47}$/;
export const SAFE_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]{0,63}$/;
export const SAFE_EVENT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const SAFE_SLOT_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
export const SAFE_LOCAL_URL_REF_RE = /^url\(#([A-Za-z_][A-Za-z0-9_-]{0,63})\)$/;
export const MAX_VNODE_STRING_PROP_LENGTH = 4_096;
export const MAX_SVG_PAINT_LENGTH = 128;
export const MAX_VNODE_TEXT_LENGTH = 16_384;
export const MAX_FRAME_TEXT_CHARS = 131_072;
export const MAX_SANITIZED_ID_CHARS = 64;
export const MAX_INBOUND_DIAG_MESSAGE_LEN = 300;
export const MAX_INBOUND_DIAG_NODE_ID_LEN = 128;

export type AddDiag = (code: Diagnostic["code"], message: string, nodeId?: string) => void;

export interface V2SanitizeOptions {
  readonly components?: ComponentRegistryPolicy;
  readonly stateSeq: number;
  /** Safe per-surface SVG ID prefix matching `/^[A-Za-z_][A-Za-z0-9_-]{0,15}$/`. */
  readonly scopeId: string;
  readonly messageId?: string;
  readonly sourceHash?: string;
  readonly pendingStates: readonly string[];
  readonly pendingNodeIds: readonly string[];
  readonly lockedStates: readonly string[];
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly maxTextLength?: number;
  readonly maxFrameTextChars?: number;
  /** Optional host resolver for remote http(s) images (default: only bounded inline PNG/JPEG/WebP). */
  readonly resolveResource?: ResolveResource;
  readonly resourcePolicy?: ResourcePolicy;
}

export interface V2SurfaceFrame {
  readonly protocolVersion: 2;
  readonly revision: number;
  readonly stateSeq: number;
  readonly messageId?: string;
  readonly sourceHash?: string;
  /**
   * Per-surface prefix the sanitizer prepended to author `id` / `name` / id-ref values (e.g.
   * `"spv2_1_"`). Renderers strip it to recover the author's own id (`data-sprout-id`).
   */
  readonly idScope?: string;
  readonly root: readonly ProtocolVNode[];
  readonly pendingStates: readonly string[];
  readonly pendingNodeIds: readonly string[];
  readonly lockedStates: readonly string[];
  readonly diagnostics?: readonly Diagnostic[];
  readonly semanticValues?: Readonly<Record<string, unknown>>;
  readonly stats: {
    readonly nodes: number;
    readonly maxDepth: number;
  };
}

export function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false;
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

export function safeIsArray(v: unknown): v is readonly unknown[] {
  try {
    return Array.isArray(v);
  } catch {
    return false;
  }
}

export const BAD_DATA_PROP = Symbol();

export function readOwnDataProp(obj: object, key: PropertyKey): unknown {
  try {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    if (!desc) return undefined;
    return "value" in desc ? desc.value : BAD_DATA_PROP;
  } catch {
    return BAD_DATA_PROP;
  }
}

export function safeOwnKeys(obj: object): string[] | null {
  try {
    return Object.getOwnPropertyNames(obj);
  } catch {
    return null;
  }
}

function fnvHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function sanitizeScopePrefix(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "sp_";
  if (/^[A-Za-z_][A-Za-z0-9_-]{0,15}$/.test(raw)) return raw;
  // Deterministic 48-bit hash prefix (16 chars, matches SAFE_SVG_ID_RE) so UUIDs,
  // digit-leading IDs, and >16-char scopeIds remain isolated instead of colliding on "sp_".
  return `sp_${fnvHashHex(raw).slice(0, 12)}_`;
}

export function scopeSvgId(prefix: string, rawId: string): string | null {
  return scopeElementId(prefix, rawId, MAX_SANITIZED_ID_CHARS);
}

export function truncateSafeUtf16(str: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (str.length <= maxLen) return str;
  let end = maxLen;
  // Never split a UTF-16 surrogate pair at the truncation boundary.
  const lastCode = str.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return str.slice(0, end);
}
