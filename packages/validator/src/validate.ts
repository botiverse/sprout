/**
 * validateFrame: the guest's frame -> a tree that only holds what the catalog allows.
 * Whatever is not in the catalog does not reach a renderer:
 *  - unknown props and events are dropped (counted, and reported as diagnostics);
 *  - a name that is not in the catalog becomes a notice with a text fallback in place
 *    and a diagnostic (UNKNOWN_COMPONENT for a component name, UNSUPPORTED_CAPABILITY
 *    for a lower-case tag); the rest of the tree is kept;
 *  - `g` is set here, from the catalog and the open policy; the guest's `g` is not read.
 *
 * Ported from the prototype's validateTree (registry.tsx) to the genui.tree/1 encoding;
 * the catalog is an argument instead of the web registry.
 */
import {
  DIAGNOSTIC_CODES, DIAGNOSTIC_PHASES, MAX_DEPTH, MAX_DIAGNOSTICS, MAX_FRAME_BYTES, MAX_ITEMS, RESERVED_KEYS, MAX_DIAGNOSTIC_MESSAGE_CHARS, MAX_GUEST_DIAGNOSTICS, MAX_NAME_CHARS, MAX_NODES,
  MAX_NODE_ID_CHARS, MAX_TITLE_CHARS, NOTICE_TYPE, PRIMITIVES_VERSION, PRIMITIVES_VERSIONS, PROTOCOL, portablePrimitives,
} from "@genui/protocol";
import type { Catalog, ComponentSpec, Diagnostic, DiagnosticCode, EventBinding, HostEnvelope, Profile, PropSchema, PropValue, StyleValue, VElement, VNode } from "@genui/protocol";
import { IMAGE_ELEMENTS, WEB_OPEN_POLICY, checkBinding, cssLoadsResources, isOpenElement, isOpenEvent, openProps, renameInlineAnimations, scopedClass } from "./openMode";
import type { ResourcePolicy } from "./resources";
import type { OpenContext, ResolveResource } from "./openMode";
import { brokenStyleRule, checkSvgRoot } from "./portable";
import { checkProp } from "./propSchema";
import type { CheckContext } from "./propSchema";
import { scopeCss } from "./scopeCss";
import { codePoints, cutCodePoints, utf8Bytes } from "./text";
import { MissingPartError } from "./treeRefs";
import type { PartStats, TreeRefs } from "./treeRefs";

export interface ValidateOptions {
  /** In front of every id and id reference of the block. Default "gu-". */
  idPrefix?: string;
  /** The frame may refer to parts sent earlier (reference mode). */
  refs?: TreeRefs;
  /** The host's envelope fields, when the caller has them (they win over the frame's). */
  envelope?: Partial<HostEnvelope>;
  /**
   * The surface's profile (@genui/protocol, primitives.ts). The host fixes it when it
   * creates the surface. Default, for a caller that only has a catalog: "web-open/1"
   * when the catalog carries an open policy, else "portable/1". Nothing in the frame is
   * looked at to choose it.
   */
  profile?: Profile;
  /**
   * "portable/1" only: the version of the portable primitives the surface draws
   * (@genui/protocol, primitives.ts). The host's choice, like the profile; default
   * "portable-primitives/1". A version this validator does not know is not replaced by
   * one it knows: every frame is refused (UNSUPPORTED_CAPABILITY, rejected).
   */
  primitivesVersion?: string;
  /**
   * The host's resource resolver. Every URL the page would LOAD (an image, a poster, a
   * media source) is denied unless this returns a URL for it, and the URL it returns is
   * the one in the tree. Absent: every remote resource is blocked (RESOURCE_BLOCKED).
   * It is trusted host code and is called synchronously, once per URL and frame.
   */
  resolveResource?: ResolveResource;
  /** What a resolved URL may be, and the trusted base for relative paths (resources.ts).
   *  Default: https without credentials, a bounded inline picture; no http, no blob, no
   *  relative path. */
  resourcePolicy?: ResourcePolicy;
  /**
   * web-open/1: the host's PUBLISHED classes: guest class name -> the host class (or
   * classes) it stands for. A guest class that is not listed is put in the surface's own
   * namespace (`<idPrefix>c-<name>`, in `class` attributes and in the selectors of the
   * guest's own <style>), so it can never select or be selected by the host's global
   * CSS. A host lists only classes whose rules it has checked (layout, no resource the
   * resolver did not allow): its own stylesheet is not behind the resolver.
   */
  publicClasses?: Readonly<Record<string, string>>;
}

export interface TreeStats extends PartStats {
  /** Diagnostics over MAX_DIAGNOSTICS: counted, not listed. */
  diagnosticsOmitted: number;
  /** Of the diagnostics listed: how many the guest sent in its frame (claims of untrusted
   *  code) and how many this validator made (facts the host found). */
  guestDiagnostics: number;
  hostDiagnostics: number;
}

/** The envelope fields of a frame that was read. */
export interface FrameEnvelope extends Partial<HostEnvelope> {
  protocol: typeof PROTOCOL;
  runtimeEpoch: number;
  frameRevision: number;
  references?: { epoch: number; baseFrameRevision: number };
}

export interface ValidatedFrame {
  tree: VNode[];
  diagnostics: Diagnostic[];
  stats: TreeStats;
  /** null when the frame itself was refused. */
  envelope: FrameEnvelope | null;
  /** The frame as a whole was refused (its envelope or the identity of its nodes cannot
   *  be relied on, or it is over a quota): `tree` is empty and is NOT what to show. The
   *  caller keeps the frame it had. */
  rejected: boolean;
  /** Reference mode, with `rejected`: the frame refers to a part this host does not have
   *  (MISSING_REFERENCE) or is not based on the frame committed last (FRAME_BASE_MISMATCH).
   *  The reference table is as it was; the caller asks the guest for one full snapshot. */
  needsFullSnapshot?: boolean;
}

/** The parent of the items being walked, when it says what it may hold. */
interface Within {
  name: string;
  content: NonNullable<ComponentSpec["content"]>;
}

/** Thrown inside the walk to refuse the whole frame; never leaves validateFrame. */
class Rejection {
  constructor(readonly code: DiagnosticCode, readonly message: string, readonly nodeId?: string, readonly needsFullSnapshot = false, readonly field?: string) {}
}

/** Why a controlled value does not fit its schema, as the code and the words of the refusal. */
function controlledMisfit(schema: PropSchema, value: unknown): { code: DiagnosticCode; why: string } {
  if (schema.kind === "string" && (typeof value === "string" || typeof value === "number")) {
    return { code: "LIMIT_EXCEEDED", why: `is ${codePoints(String(value))} characters, the limit is ${schema.max}` };
  }
  if (schema.kind === "number" && typeof value === "number" && Number.isFinite(value)) return { code: "LIMIT_EXCEEDED", why: `is outside ${schema.min}..${schema.max}` };
  return { code: "INVALID_FRAME", why: `is not a valid ${schema.kind}` };
}

const isCount = (v: unknown, min = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const cut = (text: string) => cutCodePoints(text, MAX_DIAGNOSTIC_MESSAGE_CHARS);

/**
 * The JSON text of a frame, parsed inside the frame quota: more than `maxBytes` UTF-8
 * bytes (default MAX_FRAME_BYTES) or text that is not JSON gives null and a diagnostic
 * instead of a value. This is where a frame crosses into the host.
 */
export function parseFrameText(text: string, maxBytes: number = MAX_FRAME_BYTES): { raw: unknown; diagnostic: null } | { raw: null; diagnostic: Diagnostic } {
  // A text of n UTF-16 units has between n and 3n UTF-8 bytes: count only when it matters.
  if (text.length > maxBytes || (text.length * 3 > maxBytes && utf8Bytes(text) > maxBytes)) {
    return { raw: null, diagnostic: { code: "LIMIT_EXCEEDED", phase: "validate", message: `The frame is larger than ${maxBytes} bytes`, origin: "host" } };
  }
  try {
    return { raw: JSON.parse(text) as unknown, diagnostic: null };
  } catch {
    return { raw: null, diagnostic: { code: "INVALID_FRAME", phase: "validate", message: "The frame is not JSON", origin: "host" } };
  }
}

const titleOf = (children: VNode[]): string | undefined => {
  const title = children.find((c) => typeof c !== "string" && c.t === "title");
  const text = title && typeof title !== "string" ? title.c.filter((c) => typeof c === "string").join("").trim() : "";
  return text ? text.slice(0, MAX_TITLE_CHARS) : undefined;
};

/**
 * `raw`: the parsed JSON of a frame (schema/genui.tree.v1.schema.json). It does not
 * throw for anything the frame holds: every problem is a diagnostic, and a frame that
 * cannot be used is `rejected`. With `options.refs` the call is atomic for the table: a
 * frame that is rejected has defined nothing.
 */
export function validateFrame(raw: unknown, catalog: Catalog, options: ValidateOptions = {}): ValidatedFrame {
  const idPrefix = options.idPrefix ?? "gu-";
  const profile: Profile = options.profile ?? (catalog.open ? "web-open/1" : "portable/1");
  const open = profile === "web-open/1" ? (catalog.open ?? WEB_OPEN_POLICY) : undefined;
  const components = catalog.components;
  const stats: TreeStats = { nodes: 0, droppedProps: 0, droppedEvents: 0, unknownComponents: 0, diagnosticsOmitted: 0, guestDiagnostics: 0, hostDiagnostics: 0 };
  const diagnostics: Diagnostic[] = [];
  /** `always`: a diagnostic about the whole tree takes the place of the last one when the list is full. */
  const report = (code: DiagnosticCode, message: string, nodeId?: string, always = false): void => {
    if (diagnostics.length >= MAX_DIAGNOSTICS) {
      stats.diagnosticsOmitted++;
      if (!always) return;
      // A diagnostic about the frame as a whole (structure, quota) takes the place of the last one.
      if (diagnostics.pop()!.origin === "guest") stats.guestDiagnostics--;
      else stats.hostDiagnostics--;
    }
    stats.hostDiagnostics++;
    diagnostics.push(nodeId === undefined ? { code, phase: "validate", message: cut(message), origin: "host" } : { code, phase: "validate", message: cut(message), nodeId, origin: "host" });
  };
  const refused = (code: DiagnosticCode, message: string): ValidatedFrame => {
    report(code, message, undefined, true);
    return { tree: [], diagnostics, stats, envelope: null, rejected: true };
  };

  // The primitives of the version the host named: never those of another version.
  const primitives = open ? null : portablePrimitives(options.primitivesVersion ?? PRIMITIVES_VERSION);
  if (!open && primitives === null) return refused("UNSUPPORTED_CAPABILITY", `This validator does not know the primitives version ${cutCodePoints(String(options.primitivesVersion), MAX_NAME_CHARS)} (it knows ${PRIMITIVES_VERSIONS.join(", ")})`);

  // ---- the envelope ---------------------------------------------------------------
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return refused("INVALID_FRAME", "A frame is an object");
  const frame = raw as Record<string, unknown>;
  if (frame.protocol !== PROTOCOL) return refused("UNSUPPORTED_PROTOCOL", `This validator reads ${PROTOCOL}, the frame is ${typeof frame.protocol === "string" ? cutCodePoints(frame.protocol, MAX_NAME_CHARS) : "without a protocol"}`);
  if (!isCount(frame.runtimeEpoch) || !isCount(frame.frameRevision, 1)) return refused("INVALID_FRAME", "runtimeEpoch and frameRevision must be integers");
  if (!Array.isArray(frame.root)) return refused("INVALID_FRAME", "root must be an array");
  let reference: { epoch: number; baseFrameRevision: number } | null = null;
  if (frame.references !== undefined) {
    const { epoch, baseFrameRevision } = record(frame.references);
    if (!isCount(epoch) || !isCount(baseFrameRevision)) return refused("INVALID_FRAME", "references.epoch and references.baseFrameRevision must be integers");
    if (baseFrameRevision >= frame.frameRevision) return refused("INVALID_FRAME", "references.baseFrameRevision must be an earlier frame");
    reference = { epoch, baseFrameRevision };
  }
  const envelope: FrameEnvelope = { protocol: PROTOCOL, runtimeEpoch: frame.runtimeEpoch, frameRevision: frame.frameRevision };
  if (catalog.id !== undefined) envelope.catalogId = catalog.id;
  if (catalog.version !== undefined) envelope.catalogVersion = catalog.version;
  envelope.profile = profile;
  // The host's fields: what the caller gives wins; a field of the same name in the frame
  // never overrides it. A counter that is present must be an exact integer (a frame
  // with a fractional generation is not a frame); absent stays absent (a local-only
  // surface has no generation, which is not generation 0).
  const surfaceId = options.envelope?.surfaceId ?? frame.surfaceId;
  const surfaceGeneration = options.envelope?.surfaceGeneration ?? frame.surfaceGeneration;
  const sourceRevision = options.envelope?.sourceRevision ?? frame.sourceRevision;
  const stateRevision = options.envelope?.stateRevision ?? frame.stateRevision;
  for (const [name, value] of [["surfaceGeneration", surfaceGeneration], ["sourceRevision", sourceRevision], ["stateRevision", stateRevision]] as const) {
    if (value !== undefined && !isCount(value)) return refused("INVALID_FRAME", `${name} must be an integer`);
  }
  if (typeof surfaceId === "string" && surfaceId) envelope.surfaceId = surfaceId;
  if (isCount(surfaceGeneration)) envelope.surfaceGeneration = surfaceGeneration;
  if (isCount(sourceRevision)) envelope.sourceRevision = sourceRevision;
  if (isCount(stateRevision)) envelope.stateRevision = stateRevision;
  if (reference) envelope.references = reference;

  // What the guest noticed while rendering: passed on when it is well formed.
  if (Array.isArray(frame.diagnostics)) {
    for (const entry of frame.diagnostics.slice(0, MAX_GUEST_DIAGNOSTICS)) {
      const d = record(entry);
      if (!(DIAGNOSTIC_CODES as readonly unknown[]).includes(d.code) || !(DIAGNOSTIC_PHASES as readonly unknown[]).includes(d.phase) || typeof d.message !== "string") continue;
      if (diagnostics.length >= MAX_DIAGNOSTICS) {
        stats.diagnosticsOmitted++;
        continue;
      }
      const copy: Diagnostic = { code: d.code as DiagnosticCode, phase: d.phase as Diagnostic["phase"], message: cut(d.message), origin: "guest" };
      stats.guestDiagnostics++;
      if (isCount(d.line, 1)) copy.line = d.line;
      if (typeof d.nodeId === "string" && d.nodeId.length <= MAX_NODE_ID_CHARS) copy.nodeId = d.nodeId;
      diagnostics.push(copy);
    }
  }

  const context: CheckContext = { idPrefix, ...(options.resolveResource ? { resolveResource: options.resolveResource } : {}), ...(options.resourcePolicy ? { resourcePolicy: options.resourcePolicy } : {}) };
  const openContext: OpenContext = { idPrefix, animated: [], ...(options.resolveResource ? { resolveResource: options.resolveResource } : {}), ...(options.resourcePolicy ? { resourcePolicy: options.resourcePolicy } : {}), ...(options.publicClasses ? { publicClasses: options.publicClasses } : {}) };
  const keyframes: string[] = [];
  let over: VNode | null = null;

  // References are read only in a reference frame, and only with a table.
  const refs = reference ? options.refs : undefined;
  const needsFull = (code: DiagnosticCode, message: string): ValidatedFrame => {
    refs?.rollback();
    report(code, message, undefined, true);
    return { tree: [], diagnostics, stats, envelope: null, rejected: true, needsFullSnapshot: true };
  };
  if (refs && reference && !refs.begin(reference.epoch, reference.baseFrameRevision)) {
    return needsFull("FRAME_BASE_MISMATCH", `The frame is based on frame ${reference.baseFrameRevision} of reference epoch ${reference.epoch}; this host committed frame ${refs.lastFrame} of epoch ${refs.epoch} last`);
  }

  /** A notice in place of what cannot be drawn: kind "c", type NOTICE_TYPE, the text fallback as its child. */
  const notice = (id: string, code: DiagnosticCode, text: string, detail: Record<string, PropValue>): VElement => ({ i: id, g: "c", t: NOTICE_TYPE, p: { code, ...detail }, e: {}, c: [text] });
  // Every item counts: nodes, text items, and what a reference stands for.
  let items = 0;
  const tooMany = (): void => {
    report("TREE_TOO_LARGE", `The tree has more than ${MAX_ITEMS} items (nodes and texts)`, undefined, true);
    over = notice("notice", "TREE_TOO_LARGE", `The UI has too many elements (the limit is ${MAX_ITEMS}).`, { limit: MAX_ITEMS });
  };
  /** A name that cannot be drawn here. No notice inside a drawing: an HTML element there would not be drawn at all. */
  const refuse = (name: string, registered: boolean, key: string, inSvg: boolean, out: VNode[]): void => {
    stats.unknownComponents++;
    const shown = cutCodePoints(name, MAX_NAME_CHARS);
    // A lower-case tag, or a registered name in a place it cannot be (an SVG element outside
    // <svg>, a component inside one), is something this host does not draw; any other
    // name is a component nobody registered.
    const code: DiagnosticCode = registered || /^[a-z]/.test(name) ? "UNSUPPORTED_CAPABILITY" : "UNKNOWN_COMPONENT";
    report(code, code === "UNKNOWN_COMPONENT" ? `Unknown component <${shown}>` : `<${shown}> is not supported here`, key);
    if (!inSvg) out.push(notice(key, code, code === "UNKNOWN_COMPONENT" ? `Unknown component <${shown}>` : `<${shown}> is not supported here`, { name: shown }));
  };

  /** A `style` prop: the listed properties that fit; the others are dropped one by one. Undefined when it is not an object. */
  const checkStyle = (properties: Record<string, PropSchema>, raw: unknown, name: string, key: string, portable: boolean): StyleValue | undefined => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      stats.droppedProps++;
      report("PROP_DROPPED", `<${name}>: prop "style" was dropped`, key);
      return undefined;
    }
    const style: StyleValue = {};
    for (const property of Object.keys(raw)) {
      const schema = !RESERVED_KEYS.includes(property) && Object.hasOwn(properties, property) ? properties[property] : undefined;
      const v = schema && schema.kind !== "style" ? checkProp(schema, (raw as Record<string, unknown>)[property], context) : undefined;
      if (typeof v === "string" || typeof v === "number") style[property] = v;
      else {
        stats.droppedProps++;
        report("PROP_DROPPED", `<${name}>: style property "${cutCodePoints(property, MAX_NAME_CHARS)}" was dropped`, key);
      }
    }
    // portable-primitives/1: values that contradict each other are not resolved here (two
    // platforms would resolve them differently): the style goes as a whole.
    const broken = portable ? brokenStyleRule(style) : null;
    if (broken !== null) {
      stats.droppedProps++;
      report("PROP_DROPPED", `<${name}>: prop "style" was dropped: it breaks the rule ${broken}`, key);
      return undefined;
    }
    return style;
  };

  /** One node that is not a reference: what it becomes goes on `out` (nothing, for some unknown names). */
  const place = (node: { p?: unknown; e?: unknown; c?: unknown }, name: string, key: string, depth: number, inSvg: boolean, out: VNode[], within: Within | null): void => {
    const rawProps = record(node.p);
    const rawEvents = record(node.e);
    if (open && /^[a-z]/.test(name)) {
      // Open mode: the element itself, unless it is under the floor.
      const allowed = isOpenElement(name, open) ? openProps(name, rawProps, openContext, open) : null;
      if (!allowed) {
        refuse(name, false, key, inSvg, out);
        return;
      }
      stats.droppedProps += allowed.dropped.length + allowed.blocked.length;
      for (const prop of allowed.dropped) report("PROP_DROPPED", `<${name}>: attribute "${cutCodePoints(prop, MAX_NAME_CHARS)}" was dropped`, key);
      for (const prop of allowed.blocked) report("RESOURCE_BLOCKED", `<${name}>: "${cutCodePoints(prop, MAX_NAME_CHARS)}" would load a resource the host did not allow`, key);
      if (IMAGE_ELEMENTS.includes(name) && allowed.blocked.some((prop) => !prop.startsWith("style."))) {
        // A picture that may not be loaded is not drawn as a broken image: its text
        // fallback stands in its place (nothing inside a drawing: a notice is not SVG).
        const alt = typeof rawProps.alt === "string" && rawProps.alt.trim() !== "" ? cutCodePoints(rawProps.alt.trim(), MAX_TITLE_CHARS) : "Image not shown";
        if (!inSvg) out.push(notice(key, "RESOURCE_BLOCKED", alt, { name }));
        return;
      }
      if (name === "style") {
        // Scoped to the block: selectors under its scope class, keyframes renamed.
        const text = Array.isArray(node.c) ? node.c.filter((c) => typeof c === "string").join("") : "";
        if (cssLoadsResources(text)) report("RESOURCE_BLOCKED", "<style>: url(), @import and @font-face that would load a resource were dropped", key);
        const scoped = scopeCss(text, `${idPrefix}scope`, idPrefix, (className) => scopedClass(className, idPrefix, options.publicClasses));
        keyframes.push(...scoped.keyframes);
        out.push({ i: key, g: "h", t: "style", p: {}, e: {}, c: [scoped.css] });
        return;
      }
      const events: Record<string, EventBinding> = {};
      for (const event of Object.keys(rawEvents)) {
        const binding = !RESERVED_KEYS.includes(event) && isOpenEvent(event, open) ? checkBinding(rawEvents[event]) : undefined;
        if (binding) events[event] = binding;
        else {
          stats.droppedEvents++;
          report("EVENT_DROPPED", `<${name}>: event "${cutCodePoints(event, MAX_NAME_CHARS)}" was dropped`, key);
        }
      }
      out.push({ i: key, g: "h", t: name, p: allowed.props, e: events, c: walk(node.c, depth + 1, name === "foreignObject" ? false : inSvg || name === "svg", null) });
      return;
    }
    // portable/1: a portable primitive has its own schema, which a catalog does not replace.
    const primitive = primitives !== null && Object.hasOwn(primitives, name) ? primitives[name] : undefined;
    const entry = primitive ?? (Object.hasOwn(components, name) ? components[name] : undefined);
    // An SVG element exists only inside <svg>, and inside <svg> only SVG elements do.
    if (!entry || (entry.svg === "child" && !inSvg) || (!open && inSvg && !entry.svg)) {
      refuse(name, entry !== undefined, key, inSvg, out);
      return;
    }
    // A parent that says what it holds (a span, an svg, a g, a gradient ...): anything
    // else is left out, without a notice node (it would itself be out of place there).
    if (within) {
      const allowed = primitive ? within.content.nodes.includes(name) : within.content.catalog === "svg" && entry.svg === "child";
      if (!allowed) {
        stats.unknownComponents++;
        report("UNSUPPORTED_CAPABILITY", `<${cutCodePoints(name, MAX_NAME_CHARS)}> is not supported inside <${within.name}>`, key);
        return;
      }
    }
    const p: Record<string, PropValue> = {};
    for (const prop of Object.keys(rawProps)) {
      const schema = !RESERVED_KEYS.includes(prop) && Object.hasOwn(entry.props, prop) ? entry.props[prop] : undefined;
      if (schema?.kind === "style") {
        const style = checkStyle(schema.properties, rawProps[prop], name, key, primitive !== undefined);
        if (style) p[prop] = style;
        continue;
      }
      const v = schema ? checkProp(schema, rawProps[prop], context) : undefined;
      if (v === undefined && schema && entry.controlledProps?.includes(prop)) {
        // The control's own value: never dropped (the field would turn uncontrolled) and
        // never cut. The whole frame is refused (ruling 4).
        const { code, why } = controlledMisfit(schema, rawProps[prop]);
        throw new Rejection(code, `<${name}>: the controlled value "${cutCodePoints(prop, MAX_NAME_CHARS)}" ${why}; the frame is refused`, key, false, prop);
      }
      if (v === undefined) {
        stats.droppedProps++;
        if (schema?.kind === "resource" && typeof rawProps[prop] === "string") report("RESOURCE_BLOCKED", `<${name}>: "${cutCodePoints(prop, MAX_NAME_CHARS)}" would load a resource the host did not allow`, key);
        else report("PROP_DROPPED", `<${name}>: prop "${cutCodePoints(prop, MAX_NAME_CHARS)}" was dropped`, key);
      } else p[prop] = v;
    }
    const events: Record<string, EventBinding> = {};
    for (const event of Object.keys(rawEvents)) {
      const binding = !RESERVED_KEYS.includes(event) && entry.events?.includes(event) ? checkBinding(rawEvents[event]) : undefined;
      if (binding) events[event] = binding;
      else {
        stats.droppedEvents++;
        report("EVENT_DROPPED", `<${name}>: event "${cutCodePoints(event, MAX_NAME_CHARS)}" was dropped`, key);
      }
    }
    const children = entry.children === false ? [] : walk(node.c, depth + 1, inSvg || entry.svg === "root", entry.content ? { name, content: entry.content } : null);
    if (entry.svg === "root" && p.ariaLabel === undefined) {
      const label = titleOf(children);
      if (label) p.ariaLabel = label;
    }
    const made: VElement = { i: key, g: primitive ? "p" : "c", t: name, p, e: events, c: children };
    if (primitive && name === "svg") {
      const findings = checkSvgRoot(made);
      for (const finding of findings) {
        if (finding.code === "PROP_DROPPED") stats.droppedProps++;
        report(finding.code, finding.message, finding.nodeId);
      }
      // A part kept from inside this root was changed after it was defined: no references for this surface.
      if (findings.length && refs) refs.unsafe = true;
    }
    out.push(made);
  };

  // Every node id of the frame, references expanded, in the order they were met. An id is
  // an opaque identity: it is never cut and never changed, and it must be unique in the
  // whole tree. A frame that breaks that is refused as a whole.
  const seen = new Set<string>();
  const seenOrder: string[] = [];
  const claim = (id: string): void => {
    if (seen.has(id)) throw new Rejection("INVALID_FRAME", "Two nodes of the frame have the same id", id);
    seen.add(id);
    seenOrder.push(id);
  };

  const walk = (list: unknown, depth: number, inSvg: boolean, within: Within | null): VNode[] => {
    const out: VNode[] = [];
    if (!Array.isArray(list) || over) return out;
    // As in the prototype: a children array below the last level is too deep even when it is empty.
    if (depth > MAX_DEPTH) {
      report("TREE_TOO_DEEP", `The tree is nested deeper than ${MAX_DEPTH} nodes`, undefined, true);
      over = notice("notice", "TREE_TOO_DEEP", `The UI is nested too deeply (the limit is ${MAX_DEPTH}).`, { limit: MAX_DEPTH });
      return out;
    }
    for (let i = 0; i < list.length && !over; i++) {
      const n = list[i] as unknown;
      if (typeof n === "string") {
        if (within && !within.content.text) {
          report("UNSUPPORTED_CAPABILITY", `Text is not supported inside <${within.name}>`);
          continue;
        }
        if (++items > MAX_ITEMS) {
          tooMany();
          break;
        }
        out.push(n);
        continue;
      }
      if (!n || typeof n !== "object") {
        // An explicit null is an invalid item like a number is: it is left out AND reported.
        // (undefined is not JSON; only a host-built array can hold it, and it is skipped.)
        if (n !== undefined) report("INVALID_NODE", `An item of type ${n === null ? "null" : typeof n} was left out`);
        continue;
      }
      const node = n as { i?: unknown; t?: unknown; p?: unknown; e?: unknown; c?: unknown; r?: unknown; d?: unknown };
      if (typeof node.r === "number") {
        // A part this host already has: the same node object, as it was validated then.
        const part = refs?.get(node.r);
        if (!part || part.inSvg !== inSvg || part.depth !== depth) throw new MissingPartError(`part ${node.r}`);
        stats.nodes += part.stats.nodes;
        stats.droppedProps += part.stats.droppedProps;
        stats.droppedEvents += part.stats.droppedEvents;
        stats.unknownComponents += part.stats.unknownComponents;
        if ((items += part.items) > MAX_ITEMS) {
          tooMany();
          break;
        }
        // The ids the part holds were checked when it was sent; here only against this frame's.
        for (const id of part.ids) claim(id);
        for (const kept of part.nodes) out.push(kept);
        continue;
      }
      const before = refs && typeof node.d === "number" ? { items, nodes: stats.nodes, droppedProps: stats.droppedProps, droppedEvents: stats.droppedEvents, unknownComponents: stats.unknownComponents, out: out.length, ids: seenOrder.length } : null;
      stats.nodes++;
      if (++items > MAX_ITEMS) {
        tooMany();
        break;
      }
      if (typeof node.i !== "string" || node.i === "") throw new Rejection("INVALID_FRAME", "A node without an id");
      const key = node.i;
      if (key.length > MAX_NODE_ID_CHARS && codePoints(key) > MAX_NODE_ID_CHARS) throw new Rejection("LIMIT_EXCEEDED", `A node id is longer than ${MAX_NODE_ID_CHARS} characters`);
      claim(key);
      // p, e and c may be left out (they are then {}, {} and []); anything else in their
      // place, null included, is not a node. A type that starts with "$" is the host's.
      const shapeProblem =
        typeof node.t !== "string" || node.t === "" ? "A node without a type"
        : node.t.charCodeAt(0) === 36 ? `The type ${cutCodePoints(node.t, MAX_NAME_CHARS)} is reserved`
        : (node.p !== undefined && !isRecord(node.p)) || (node.e !== undefined && !isRecord(node.e)) ? "p and e must be objects when they are present"
        : node.c !== undefined && !Array.isArray(node.c) ? "c must be an array when it is present"
        : null;
      if (shapeProblem !== null) {
        stats.unknownComponents++;
        report("INVALID_NODE", shapeProblem, key);
        if (!inSvg) out.push(notice(key, "INVALID_NODE", "Invalid node", {}));
      } else place(node, node.t as string, key, depth, inSvg, out, within);
      if (before && refs && !over) {
        const defined = refs.define(node.d as number, {
          nodes: out.slice(before.out),
          ids: seenOrder.slice(before.ids),
          items: items - before.items,
          inSvg,
          depth,
          stats: { nodes: stats.nodes - before.nodes, droppedProps: stats.droppedProps - before.droppedProps, droppedEvents: stats.droppedEvents - before.droppedEvents, unknownComponents: stats.unknownComponents - before.unknownComponents },
        });
        if (!defined) throw new Rejection("INVALID_FRAME", `Part ${String(node.d)} is defined twice in one reference epoch`);
      }
    }
    return out;
  };

  let nodes: VNode[];
  try {
    nodes = walk(frame.root, 1, false, null);
  } catch (e) {
    if (e instanceof MissingPartError) return needsFull("MISSING_REFERENCE", `The frame refers to ${e.message}, which this host does not have at that place`);
    if (!(e instanceof Rejection)) throw e;
    refs?.rollback();
    report(e.code, e.message, e.nodeId, true);
    if (e.field !== undefined) diagnostics[diagnostics.length - 1]!.field = e.field;
    return { tree: [], diagnostics, stats, envelope: null, rejected: true };
  }
  refs?.commit(frame.frameRevision);
  if (refs && (keyframes.length > 0 || openContext.animated.length > 0)) refs.unsafe = true;
  if (keyframes.length) renameInlineAnimations(openContext.animated, keyframes, idPrefix);
  return { tree: over ? [over] : nodes, diagnostics, stats, envelope, rejected: false };
}
