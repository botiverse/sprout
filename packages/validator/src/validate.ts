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
  DIAGNOSTIC_CODES, DIAGNOSTIC_PHASES, MAX_DEPTH, MAX_DIAGNOSTICS, MAX_DIAGNOSTIC_MESSAGE_CHARS, MAX_GUEST_DIAGNOSTICS, MAX_NAME_CHARS, MAX_NODES,
  MAX_NODE_ID_CHARS, MAX_TITLE_CHARS, NOTICE_TYPE, PRIMITIVE_TAGS, PROTOCOL,
} from "@genui/protocol";
import type { Catalog, Diagnostic, DiagnosticCode, EventBinding, HostEnvelope, NodeKind, PropValue, VElement, VNode } from "@genui/protocol";
import { checkBinding, isOpenElement, isOpenEvent, openProps, renameInlineAnimations } from "./openMode";
import type { OpenContext } from "./openMode";
import { checkProp } from "./propSchema";
import type { CheckContext } from "./propSchema";
import { scopeCss } from "./scopeCss";
import { MissingPartError } from "./treeRefs";
import type { PartStats, TreeRefs } from "./treeRefs";

export interface ValidateOptions {
  /** In front of every id and id reference of the block. Default "gu-". */
  idPrefix?: string;
  /** The frame may refer to parts sent earlier (reference mode). */
  refs?: TreeRefs;
  /** The host's envelope fields, when the caller has them (they win over the frame's). */
  envelope?: Partial<HostEnvelope>;
}

export interface TreeStats extends PartStats {
  /** Diagnostics over MAX_DIAGNOSTICS: counted, not listed. */
  diagnosticsOmitted: number;
}

/** The envelope fields of a frame that was read. */
export interface FrameEnvelope extends Partial<HostEnvelope> {
  protocol: typeof PROTOCOL;
  runtimeEpoch: number;
  frameRevision: number;
  references?: { epoch: number };
}

export interface ValidatedFrame {
  tree: VNode[];
  diagnostics: Diagnostic[];
  stats: TreeStats;
  /** null when the frame itself was refused (UNSUPPORTED_PROTOCOL, INVALID_FRAME). */
  envelope: FrameEnvelope | null;
}

const isCount = (v: unknown, min = 0): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const cut = (text: string) => text.slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS);

const titleOf = (children: VNode[]): string | undefined => {
  const title = children.find((c) => typeof c !== "string" && c.t === "title");
  const text = title && typeof title !== "string" ? title.c.filter((c) => typeof c === "string").join("").trim() : "";
  return text ? text.slice(0, MAX_TITLE_CHARS) : undefined;
};

/**
 * `raw`: the parsed JSON of a frame (schema/genui.tree.v1.schema.json). Throws
 * MissingPartError when the frame refers to a part `options.refs` does not have; every
 * other problem is a diagnostic.
 */
export function validateFrame(raw: unknown, catalog: Catalog, options: ValidateOptions = {}): ValidatedFrame {
  const idPrefix = options.idPrefix ?? "gu-";
  const open = catalog.open;
  const components = catalog.components;
  const stats: TreeStats = { nodes: 0, droppedProps: 0, droppedEvents: 0, unknownComponents: 0, diagnosticsOmitted: 0 };
  const diagnostics: Diagnostic[] = [];
  /** `always`: a diagnostic about the whole tree takes the place of the last one when the list is full. */
  const report = (code: DiagnosticCode, message: string, nodeId?: string, always = false): void => {
    if (diagnostics.length >= MAX_DIAGNOSTICS) {
      stats.diagnosticsOmitted++;
      if (!always) return;
      diagnostics.pop();
    }
    diagnostics.push(nodeId === undefined ? { code, phase: "validate", message: cut(message) } : { code, phase: "validate", message: cut(message), nodeId });
  };
  const refused = (code: DiagnosticCode, message: string): ValidatedFrame => {
    report(code, message);
    return { tree: [], diagnostics, stats, envelope: null };
  };

  // ---- the envelope ---------------------------------------------------------------
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return refused("INVALID_FRAME", "A frame is an object");
  const frame = raw as Record<string, unknown>;
  if (frame.protocol !== PROTOCOL) return refused("UNSUPPORTED_PROTOCOL", `This validator reads ${PROTOCOL}, the frame is ${typeof frame.protocol === "string" ? frame.protocol.slice(0, MAX_NAME_CHARS) : "without a protocol"}`);
  if (!isCount(frame.runtimeEpoch) || !isCount(frame.frameRevision, 1)) return refused("INVALID_FRAME", "runtimeEpoch and frameRevision must be integers");
  if (!Array.isArray(frame.root)) return refused("INVALID_FRAME", "root must be an array");
  let refEpoch: number | null = null;
  if (frame.references !== undefined) {
    const epoch = record(frame.references).epoch;
    if (!isCount(epoch)) return refused("INVALID_FRAME", "references.epoch must be an integer");
    refEpoch = epoch;
  }
  const envelope: FrameEnvelope = { protocol: PROTOCOL, runtimeEpoch: frame.runtimeEpoch, frameRevision: frame.frameRevision };
  const surfaceId = options.envelope?.surfaceId ?? frame.surfaceId;
  const sourceRevision = options.envelope?.sourceRevision ?? frame.sourceRevision;
  const stateRevision = options.envelope?.stateRevision ?? frame.stateRevision;
  if (typeof surfaceId === "string" && surfaceId) envelope.surfaceId = surfaceId;
  if (isCount(sourceRevision)) envelope.sourceRevision = sourceRevision;
  if (isCount(stateRevision)) envelope.stateRevision = stateRevision;
  if (refEpoch !== null) envelope.references = { epoch: refEpoch };

  // What the guest noticed while rendering: passed on when it is well formed.
  if (Array.isArray(frame.diagnostics)) {
    for (const entry of frame.diagnostics.slice(0, MAX_GUEST_DIAGNOSTICS)) {
      const d = record(entry);
      if (!(DIAGNOSTIC_CODES as readonly unknown[]).includes(d.code) || !(DIAGNOSTIC_PHASES as readonly unknown[]).includes(d.phase) || typeof d.message !== "string") continue;
      if (diagnostics.length >= MAX_DIAGNOSTICS) {
        stats.diagnosticsOmitted++;
        continue;
      }
      const copy: Diagnostic = { code: d.code as DiagnosticCode, phase: d.phase as Diagnostic["phase"], message: cut(d.message) };
      if (isCount(d.line, 1)) copy.line = d.line;
      if (typeof d.nodeId === "string") copy.nodeId = d.nodeId.slice(0, MAX_NODE_ID_CHARS);
      diagnostics.push(copy);
    }
  }

  const context: CheckContext = { idPrefix };
  const openContext: OpenContext = { idPrefix, animated: [] };
  const keyframes: string[] = [];
  let over: VNode | null = null;

  const refs = options.refs;
  if (refs) refs.begin(refEpoch);

  /** A notice in place of what cannot be drawn: kind "c", type NOTICE_TYPE, the text fallback as its child. */
  const notice = (id: string, code: DiagnosticCode, text: string, detail: Record<string, PropValue>): VElement => ({ i: id, g: "c", t: NOTICE_TYPE, p: { code, ...detail }, e: {}, c: [text] });
  const tooMany = (): void => {
    report("TREE_TOO_LARGE", `The tree has more than ${MAX_NODES} nodes`, undefined, true);
    over = notice("notice", "TREE_TOO_LARGE", `The UI has too many elements (the limit is ${MAX_NODES}).`, { limit: MAX_NODES });
  };
  /** A name that cannot be drawn here. No notice inside a drawing: an HTML element there would not be drawn at all. */
  const refuse = (name: string, registered: boolean, key: string, inSvg: boolean, out: VNode[]): void => {
    stats.unknownComponents++;
    const shown = name.slice(0, MAX_NAME_CHARS);
    // A lower-case tag, or a registered name in a place it cannot be (an SVG element outside
    // <svg>, a component inside one), is something this host does not draw; any other
    // name is a component nobody registered.
    const code: DiagnosticCode = registered || /^[a-z]/.test(name) ? "UNSUPPORTED_CAPABILITY" : "UNKNOWN_COMPONENT";
    report(code, code === "UNKNOWN_COMPONENT" ? `Unknown component <${shown}>` : `<${shown}> is not supported here`, key);
    if (!inSvg) out.push(notice(key, code, code === "UNKNOWN_COMPONENT" ? `Unknown component <${shown}>` : `<${shown}> is not supported here`, { name: shown }));
  };
  const kindOf = (name: string, viaOpen: boolean): NodeKind => (PRIMITIVE_TAGS.includes(name) ? "p" : viaOpen ? "h" : "c");

  /** One node that is not a reference: what it becomes goes on `out` (nothing, for some unknown names). */
  const place = (node: { p?: unknown; e?: unknown; c?: unknown }, name: string, key: string, depth: number, inSvg: boolean, out: VNode[]): void => {
    const rawProps = record(node.p);
    const rawEvents = record(node.e);
    if (open && /^[a-z]/.test(name)) {
      // Open mode: the element itself, unless it is under the floor.
      const allowed = isOpenElement(name, open) ? openProps(name, rawProps, openContext, open) : null;
      if (!allowed) {
        refuse(name, false, key, inSvg, out);
        return;
      }
      stats.droppedProps += allowed.dropped.length;
      for (const prop of allowed.dropped) report("PROP_DROPPED", `<${name}>: attribute "${prop.slice(0, MAX_NAME_CHARS)}" was dropped`, key);
      if (name === "style") {
        // Scoped to the block: selectors under its scope class, keyframes renamed.
        const text = Array.isArray(node.c) ? node.c.filter((c) => typeof c === "string").join("") : "";
        const scoped = scopeCss(text, `${idPrefix}scope`, idPrefix);
        keyframes.push(...scoped.keyframes);
        out.push({ i: key, g: kindOf(name, true), t: "style", p: {}, e: {}, c: [scoped.css] });
        return;
      }
      const events: Record<string, EventBinding> = {};
      for (const event of Object.keys(rawEvents)) {
        const binding = isOpenEvent(event) ? checkBinding(rawEvents[event]) : undefined;
        if (binding) events[event] = binding;
        else {
          stats.droppedEvents++;
          report("EVENT_DROPPED", `<${name}>: event "${event.slice(0, MAX_NAME_CHARS)}" was dropped`, key);
        }
      }
      out.push({ i: key, g: kindOf(name, true), t: name, p: allowed.props, e: events, c: walk(node.c, depth + 1, name === "foreignObject" ? false : inSvg || name === "svg") });
      return;
    }
    const entry = Object.hasOwn(components, name) ? components[name] : undefined;
    // An SVG element exists only inside <svg>, and inside <svg> only SVG elements do.
    if (!entry || (entry.svg === "child" && !inSvg) || (!open && inSvg && !entry.svg)) {
      refuse(name, entry !== undefined, key, inSvg, out);
      return;
    }
    const p: Record<string, PropValue> = {};
    for (const prop of Object.keys(rawProps)) {
      const schema = Object.hasOwn(entry.props, prop) ? entry.props[prop] : undefined;
      const v = schema ? checkProp(schema, rawProps[prop], context) : undefined;
      if (v === undefined) {
        stats.droppedProps++;
        report("PROP_DROPPED", `<${name}>: prop "${prop.slice(0, MAX_NAME_CHARS)}" was dropped`, key);
      } else p[prop] = v;
    }
    const events: Record<string, EventBinding> = {};
    for (const event of Object.keys(rawEvents)) {
      const binding = entry.events?.includes(event) ? checkBinding(rawEvents[event]) : undefined;
      if (binding) events[event] = binding;
      else {
        stats.droppedEvents++;
        report("EVENT_DROPPED", `<${name}>: event "${event.slice(0, MAX_NAME_CHARS)}" was dropped`, key);
      }
    }
    const children = entry.children === false ? [] : walk(node.c, depth + 1, inSvg || entry.svg === "root");
    if (entry.svg === "root") {
      const label = titleOf(children);
      if (label) p.ariaLabel = label;
    }
    out.push({ i: key, g: kindOf(name, false), t: name, p, e: events, c: children });
  };

  const walk = (list: unknown, depth: number, inSvg: boolean): VNode[] => {
    const out: VNode[] = [];
    // Ids must be unique among siblings, whatever the guest sent.
    const keys = new Set<string>();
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
        out.push(n);
        continue;
      }
      if (!n || typeof n !== "object") {
        if (n !== null && n !== undefined) report("INVALID_NODE", `An item of type ${typeof n} was left out`);
        continue;
      }
      const node = n as { i?: unknown; t?: unknown; p?: unknown; e?: unknown; c?: unknown; r?: unknown; d?: unknown };
      if (typeof node.r === "number") {
        // A part this host already has: the same node object, as it was validated then.
        const part = refs?.parts.get(node.r);
        if (!part || part.inSvg !== inSvg || part.depth !== depth) throw new MissingPartError(`part ${node.r}`);
        stats.nodes += part.stats.nodes;
        stats.droppedProps += part.stats.droppedProps;
        stats.droppedEvents += part.stats.droppedEvents;
        stats.unknownComponents += part.stats.unknownComponents;
        if (stats.nodes > MAX_NODES) {
          tooMany();
          break;
        }
        let partKey = part.key;
        if (keys.has(partKey)) partKey += "#" + i;
        keys.add(partKey);
        for (const kept of part.nodes) out.push(typeof kept !== "string" && kept.i !== partKey ? { ...kept, i: partKey } : kept);
        continue;
      }
      const before = refs && typeof node.d === "number" ? { nodes: stats.nodes, droppedProps: stats.droppedProps, droppedEvents: stats.droppedEvents, unknownComponents: stats.unknownComponents, out: out.length } : null;
      if (++stats.nodes > MAX_NODES) {
        tooMany();
        break;
      }
      const rawKey = typeof node.i === "string" && node.i ? node.i.slice(0, MAX_NODE_ID_CHARS) : String(i);
      let key = rawKey;
      if (keys.has(key)) {
        key += "#" + i;
        report("DUPLICATE_KEY", `Two siblings have the id ${rawKey.slice(0, MAX_NAME_CHARS)}`, key);
      }
      keys.add(key);
      if (typeof node.t !== "string" || node.t === "") {
        stats.unknownComponents++;
        report("INVALID_NODE", "A node without a type", key);
        if (!inSvg) out.push(notice(key, "INVALID_NODE", "Invalid node", {}));
      } else place(node, node.t, key, depth, inSvg, out);
      if (before && refs && !over) {
        refs.define(node.d as number, {
          nodes: out.slice(before.out),
          key: rawKey,
          inSvg,
          depth,
          stats: { nodes: stats.nodes - before.nodes, droppedProps: stats.droppedProps - before.droppedProps, droppedEvents: stats.droppedEvents - before.droppedEvents, unknownComponents: stats.unknownComponents - before.unknownComponents },
        });
      }
    }
    return out;
  };

  const nodes = walk(frame.root, 1, false);
  if (refs && (keyframes.length > 0 || openContext.animated.length > 0)) refs.unsafe = true;
  if (keyframes.length) renameInlineAnimations(openContext.animated, keyframes, idPrefix);
  return { tree: over ? [over] : nodes, diagnostics, stats, envelope };
}
