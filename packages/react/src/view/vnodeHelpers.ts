/**
 * Pure VNode lookup, removed-item labeling, and text-input conflict-probing helpers
 * for `<SproutView>`.
 */
import type {
  VElement as ProtocolVElement,
  VNode as ProtocolVNode,
  SharedOpRequest,
  SproutDeclaration,
} from "@sprout-build/protocol";
import type { SproutRuntime } from "@sprout-build/core";
import { INPUT_TAGS, isPlainRecord, readOwnData } from "../constants.js";
import { MAX_STAGE_NAME_CHARS, sanitizeHostDisplayText } from "../hostText.js";
import type { ActiveDispatchInput, InputArgsKind, InputOpBinding } from "./types.js";

export function findVNodeById(
  nodes: readonly ProtocolVNode[] | undefined,
  targetNodeId?: string,
): ProtocolVElement | undefined {
  if (!nodes || !targetNodeId) return undefined;
  const walk = (list: readonly ProtocolVNode[]): ProtocolVElement | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === targetNodeId) return n;
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return walk(nodes);
}

export function hasMatchingTargetHandler(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId: string,
  handlerId: string,
): boolean {
  const el = findVNodeById(nodes, sourceNodeId);
  if (!el || !isPlainRecord(el.events)) return false;
  if (isPlainRecord(el.props) && readOwnData(el.props, "disabled") === true) return false;
  for (const v of Object.values(el.events)) {
    if (v === handlerId) return true;
  }
  return false;
}

export function findVNodeItemLabel(
  nodes: readonly ProtocolVNode[] | undefined,
  targetNodeId?: string,
): string | undefined {
  if (!nodes || !targetNodeId) return undefined;
  const walk = (list: readonly ProtocolVNode[]): string | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === targetNodeId) {
        // Only treat form-control labels as item names; buttons carry action verbs, never field names.
        if (n.tag === "button" || n.tag === "Button") return undefined;
        const props = isPlainRecord(n.props) ? n.props : null;
        if (props) {
          for (const k of ["label", "aria-label", "placeholder"] as const) {
            const v = readOwnData(props, k);
            if (typeof v === "string") {
              const clean = sanitizeHostDisplayText(v, MAX_STAGE_NAME_CHARS);
              if (clean) return clean;
            }
          }
        }
        return undefined;
      }
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return walk(nodes);
}

function extractVNodeDisplayText(node: ProtocolVNode): string {
  if (typeof node === "string") return node;
  if (node.tag === "button" || node.tag === "Button") return "";
  if (node.children) {
    for (const c of node.children) {
      const text = extractVNodeDisplayText(c);
      const clean = sanitizeHostDisplayText(text, MAX_STAGE_NAME_CHARS);
      if (clean) return clean;
    }
  }
  return "";
}

export function resolveRemovedItemLabel(
  rt: SproutRuntime,
  preDispatchRoot: readonly ProtocolVNode[] | undefined,
  stateName: string,
  itemId: string,
): string | undefined {
  const st = rt.confirmedViewerSnapshot.states[stateName];
  if (st && st.kind === "list" && Array.isArray(st.items)) {
    const found = st.items.find((it) => it.id === itemId);
    if (found) {
      const val = found.value;
      if (typeof val === "string") {
        const clean = sanitizeHostDisplayText(val, MAX_STAGE_NAME_CHARS);
        if (clean) return clean;
      } else if (isPlainRecord(val)) {
        for (const k of ["text", "title", "label", "name"] as const) {
          const v = readOwnData(val, k);
          if (typeof v === "string") {
            const clean = sanitizeHostDisplayText(v, MAX_STAGE_NAME_CHARS);
            if (clean) return clean;
          }
        }
        for (const k of Object.keys(val)) {
          const v = readOwnData(val, k);
          if (typeof v === "string") {
            const clean = sanitizeHostDisplayText(v, MAX_STAGE_NAME_CHARS);
            if (clean) return clean;
          }
        }
      }
    }
  }
  if (preDispatchRoot && itemId) {
    const keySuffix = `:k_${itemId}`;
    const walk = (list: readonly ProtocolVNode[]): string | undefined => {
      for (const n of list) {
        if (typeof n === "string") continue;
        if (n.id.endsWith(keySuffix) || n.id === `k_${itemId}`) {
          const text = extractVNodeDisplayText(n);
          if (text) return text;
        }
        if (n.children) {
          const hit = walk(n.children);
          if (hit) return hit;
        }
        if (n.slots) {
          for (const slotNodes of Object.values(n.slots)) {
            const hit = walk(slotNodes);
            if (hit) return hit;
          }
        }
      }
      return undefined;
    };
    const found = walk(preDispatchRoot);
    if (found) return found;
  }
  return sanitizeHostDisplayText(stateName, MAX_STAGE_NAME_CHARS) || undefined;
}

export function findEventKeyForHandler(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId: string | undefined,
  handlerId: string,
): string | undefined {
  const el = findVNodeById(nodes, sourceNodeId);
  if (!el || !isPlainRecord(el.events)) return undefined;
  for (const [k, v] of Object.entries(el.events)) {
    if (v === handlerId) return k;
  }
  return undefined;
}

export function detectInputArgsKind(args: readonly unknown[]): InputArgsKind | undefined {
  const first = args[0];
  if (typeof first === "string") return "string";
  if (isPlainRecord(first)) {
    const direct = readOwnData(first, "value");
    if (typeof direct === "string") return "value-obj";
    const ev = readOwnData(first, "$event");
    if (isPlainRecord(ev) && typeof readOwnData(ev, "value") === "string") return "event";
  }
  return undefined;
}

export function isTextChangeEvent(args: readonly unknown[], eventKey: string | undefined): boolean {
  if (eventKey) {
    return eventKey === "valueChange" || eventKey === "change" || eventKey === "input";
  }
  const first = args[0];
  if (typeof first === "string") return true;
  if (isPlainRecord(first)) {
    const ev = readOwnData(first, "$event");
    if (isPlainRecord(ev)) {
      const t = readOwnData(ev, "type");
      return t === "change" || t === "input" || t === "compositionend";
    }
  }
  return false;
}

export function buildInputProbeArgs(
  draftText: string,
  argsKind: InputArgsKind | undefined,
  eventKey: string | undefined,
): readonly unknown[] {
  if (argsKind === "string" || (!argsKind && eventKey === "valueChange")) {
    return [draftText];
  }
  if (argsKind === "value-obj") {
    return [{ value: draftText }];
  }
  return [{ $event: { type: eventKey === "input" ? "input" : "change", value: draftText } }];
}

export function resolveLiveInputHandler(
  nodes: readonly ProtocolVNode[] | undefined,
  anchorNodeId: string,
  preferredEventKey: string | undefined,
):
  | { readonly mounted: false }
  | { readonly mounted: true; readonly handlerId?: string; readonly eventKey?: string } {
  const el = findVNodeById(nodes, anchorNodeId);
  if (!el || !INPUT_TAGS.has(el.tag)) return { mounted: false };
  const events = isPlainRecord(el.events) ? el.events : null;
  if (events) {
    if (preferredEventKey) {
      const preferred = readOwnData(events, preferredEventKey);
      if (typeof preferred === "string" && preferred) {
        return { mounted: true, handlerId: preferred, eventKey: preferredEventKey };
      }
    }
    for (const key of ["valueChange", "change", "input"] as const) {
      const hid = readOwnData(events, key);
      if (typeof hid === "string" && hid) {
        return { mounted: true, handlerId: hid, eventKey: key };
      }
    }
  }
  return { mounted: true };
}

export function extractInputEventText(args: readonly unknown[]): string | undefined {
  const first = args[0];
  if (typeof first === "string") return first;
  if (isPlainRecord(first)) {
    const direct = readOwnData(first, "value");
    if (typeof direct === "string") return direct;
    const ev = readOwnData(first, "$event");
    if (isPlainRecord(ev)) {
      const evVal = readOwnData(ev, "value");
      if (typeof evVal === "string") return evVal;
    }
  }
  return undefined;
}

export function matchOpToInputDraft(
  wireOp: SharedOpRequest,
  sourceNodeId: string | undefined,
  activeInput: ActiveDispatchInput | null,
): InputOpBinding {
  if (
    !activeInput ||
    !activeInput.isTextChange ||
    activeInput.text === undefined ||
    !sourceNodeId ||
    activeInput.nodeId !== sourceNodeId
  ) {
    return { bindsInput: false };
  }
  if (wireOp.op.type === "set") {
    const val = wireOp.op.value;
    if (typeof val === "string" && val === activeInput.text) {
      return {
        bindsInput: true,
        draftText: activeInput.text,
        draftKind: "string",
        draftHandlerId: activeInput.handlerId,
        draftEventKey: activeInput.eventKey,
        draftArgsKind: activeInput.argsKind,
      };
    }
    if (
      typeof val === "number" &&
      Number.isFinite(val) &&
      activeInput.text.trim() !== "" &&
      Number(activeInput.text) === val
    ) {
      return {
        bindsInput: true,
        draftText: activeInput.text,
        draftKind: "number",
        draftHandlerId: activeInput.handlerId,
        draftEventKey: activeInput.eventKey,
        draftArgsKind: activeInput.argsKind,
      };
    }
  }
  return { bindsInput: false, fromInputMismatch: true };
}

export function isNumericConflictInput(
  draftKind: "string" | "number" | undefined,
  decl: SproutDeclaration | null | undefined,
  stateName: string,
  nodes: readonly ProtocolVNode[] | undefined,
  anchorNodeId: string | undefined,
): boolean {
  if (draftKind === "number") return true;
  const spec = decl?.shared[stateName];
  if (
    spec &&
    (spec.kind === "field" || spec.kind === "perUser") &&
    (spec.value === "number" ||
      (typeof spec.value === "object" && "type" in spec.value && spec.value.type === "number"))
  ) {
    return true;
  }
  if (anchorNodeId) {
    const el = findVNodeById(nodes, anchorNodeId);
    if (el && isPlainRecord(el.props) && el.props.type === "number") return true;
  }
  return false;
}

/**
 * Per Kirby msg=e9a4b2db & Tenny msg=48ce3a73: an empty number box is NEVER `0`.
 * Nullable/clearable fields emit `set(null)` or `clear` (accepted); coercing `""` to `0`
 * (e.g. `Number("") === 0`) is rejected so the conflict row shows the unaccepted-draft UX.
 */
export function isEmptyNumberZeroCoercion(
  draftText: string | undefined,
  numeric: boolean,
  wireOp: SharedOpRequest | null | undefined,
): boolean {
  return (
    numeric &&
    typeof draftText === "string" &&
    draftText.trim() === "" &&
    wireOp?.op.type === "set" &&
    wireOp.op.value === 0
  );
}

/**
 * Matches ONLY when `sourceNodeId` itself is a text input/textarea in the rendered VNode tree.
 * Never falls back to an unrelated sibling or first `<Input>` (e.g. button-triggered field edits).
 */
export function locateConflictInputAnchor(
  nodes: readonly ProtocolVNode[] | undefined,
  sourceNodeId?: string,
): string | undefined {
  if (!nodes || !sourceNodeId) return undefined;
  const walk = (list: readonly ProtocolVNode[]): string | undefined => {
    for (const n of list) {
      if (typeof n === "string") continue;
      if (n.id === sourceNodeId) {
        return INPUT_TAGS.has(n.tag) ? n.id : undefined;
      }
      if (n.children) {
        const hit = walk(n.children);
        if (hit) return hit;
      }
      if (n.slots) {
        for (const slotNodes of Object.values(n.slots)) {
          const hit = walk(slotNodes);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  };
  return walk(nodes);
}
