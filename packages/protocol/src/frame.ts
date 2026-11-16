/**
 * The frame: what one render of a surface is, as JSON. See README.md for the prose and
 * schema/genui.tree.v1.schema.json for the schema; the three say the same thing.
 *
 * The envelope uses long keys. A node uses the compact keys {i,g,t,p,e,c}; NODE_KEYS is
 * the fixed mapping to the long names the design documents use.
 */
import type { Diagnostic } from "./diagnostics";

export const PROTOCOL = "genui.tree/1";

/** Compact key -> documented long key, for a node, a reference and an event binding. */
export const NODE_KEYS = {
  i: "id",
  g: "kind",
  t: "type",
  p: "props",
  e: "events",
  c: "children",
  /** Reference mode only: this node (with everything under it) is kept by the host as part `d`. */
  d: "definesPart",
} as const;
export const REFERENCE_KEYS = { r: "part" } as const;
export const EVENT_BINDING_KEYS = { h: "handler", e: "epoch" } as const;

/**
 * Node kinds (`g`). Exactly three:
 *  - "c": a registered catalog component;
 *  - "p": a portable primitive (profile "portable/1"), one of PRIMITIVE_TAGS;
 *  - "h": an HTML / SVG element of the "web-open/1" profile.
 * The guest's value is a claim. The validator sets `g` from the catalog and the open-mode
 * policy and never copies the claim.
 */
export type NodeKind = "c" | "p" | "h";
export const NODE_KINDS: readonly NodeKind[] = ["c", "p", "h"];
export const KIND_NAMES = { c: "component", p: "primitive", h: "html" } as const;

/** The tags that are kind "p" in the "portable/1" profile: portable-primitives/1 (primitives.ts
 *  has what each may hold). A set that can be declared and validated; not a claim that
 *  every platform has implemented each of them. */
export const PRIMITIVE_TAGS: readonly string[] = ["div", "span", "svg", "path", "circle", "rect", "g", "text", "linearGradient", "stop"];

/** Types the host makes itself, never the guest: a notice in place of what cannot be drawn.
 *  Every type that starts with "$" is reserved: a guest node with one is INVALID_NODE, and
 *  a catalog cannot register one. */
export const NOTICE_TYPE = "$notice";

/** Only bounded JSON crosses: no functions, elements, DOM / native references or host handles. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** One event of a node: which guest handler it calls, and the runtime epoch that issued the id. */
export interface EventBinding {
  /** Handler id: an integer. 0.. by position in the frame; negative for a handler inside a
   *  part the host keeps (reference mode). Only ever handed back to the guest. */
  h: number;
  /** `runtimeEpoch` of the frame that first carried this binding. */
  e: number;
}

/** A node as the guest sends it. `p`, `e`, `c` may be left out when empty. */
export interface WireNode {
  i: string;
  g: NodeKind;
  t: string;
  p?: Record<string, JsonValue>;
  e?: Record<string, EventBinding>;
  c?: WireItem[];
  d?: number;
}
/** Reference mode: the part the host was sent earlier with `d` equal to `r`. */
export interface WireReference {
  r: number;
}
/** A text node is a bare string. */
export type WireItem = string | WireNode | WireReference;

/** The fields the guest runtime knows. */
export interface GuestFrame {
  protocol: typeof PROTOCOL;
  /** The epoch of the guest INSTANCE that rendered the frame. The session assigns it when
   *  it creates the instance (1 for a surface's first, one more for each replacement: a
   *  new source revision, a finished source that starts in a new instance), tells the
   *  guest, and the guest echoes it. A load into the same instance (a streamed chunk) does
   *  not change it: it is not a load count. Handler ids are issued under it. It says
   *  nothing about the surface's persistent identity: that is surfaceGeneration. */
  runtimeEpoch: number;
  /** Frames this guest instance produced so far, from 1. It restarts with a new runtimeEpoch. */
  frameRevision: number;
  /** Present exactly when the frame is in reference mode: the epoch of the reference
   *  table, and the `frameRevision` of the reference frame this one is based on (the one
   *  that came out before it in the same epoch; 0 for the first frame of an epoch, which
   *  is a full rebuild and holds no reference). */
  references?: { epoch: number; baseFrameRevision: number };
  /** What the guest noticed while rendering (duplicate keys, function props that are not events). */
  diagnostics?: Diagnostic[];
  /** The top-level items, in order (a root component may return several, or text). */
  root: WireItem[];
}
/** The fields the host adds. A field of the same name in a guest's frame never overrides the host's. */
export interface HostEnvelope {
  surfaceId: string;
  /** The host's PERSISTENT generation of this surface id (a reused id starts a new one).
   *  It does not change when the guest instance is replaced, and is independent of
   *  runtimeEpoch. A local-only surface has none: absent is not generation 0, and gives
   *  no persistence or collaboration. An exact integer in 0..MAX_SAFE_INTEGER. */
  surfaceGeneration?: number;
  sourceRevision: number;
  stateRevision: number;
  /** The identity of the catalog and the profile the frame was validated under (fixed for the surface). */
  catalogId?: string;
  catalogVersion?: string;
  profile?: string;
}
/** The complete frame of the design: the guest's fields and the host's. */
export interface Frame extends GuestFrame, HostEnvelope {}

/** A style object of an open-mode element. */
export type StyleValue = Record<string, string | number>;
export type PropValue = string | number | boolean | StyleValue;

/** A node after validation: every key present, `g` set by the validator. */
export interface VElement {
  i: string;
  g: NodeKind;
  t: string;
  p: Record<string, PropValue>;
  e: Record<string, EventBinding>;
  c: VNode[];
}
export type VNode = string | VElement;
