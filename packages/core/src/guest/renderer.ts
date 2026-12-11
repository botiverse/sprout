/**
 * Guest virtual-tree renderer: props/events/slots serialization, component
 * reconciliation, ErrorBoundary / Context evaluation, and frame emission.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import {
  MAX_FRAME_TEXT_CHARS,
  MAX_JSON_PROP_CHARS,
  MAX_TEXT_NODE_CHARS,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "@sprout-build/protocol";
import type { GuestEventHelpers } from "./events.js";
import type { GuestHooksModule } from "./hooks.js";
import type { GuestJsxPrimitives } from "./jsx.js";
import { GUEST_LIMITS } from "./types.js";
import type {
  ContextObj,
  GuestCoreHelpers,
  GuestNote,
  GuestPrimordials,
  GuestState,
} from "./types.js";

const SAFE_SLOT_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const SAFE_KEY_SEG_RE = /^[A-Za-z0-9_-]{1,24}$/;

export interface GuestRendererModule {
  renderTree: () => Record<string, any>;
}

export function createRendererModule(
  p: GuestPrimordials,
  state: GuestState,
  jsx: GuestJsxPrimitives,
  hooks: GuestHooksModule,
  events: GuestEventHelpers,
  helpers: GuestCoreHelpers,
): GuestRendererModule {
  function note(code: string, message: string, nodeId?: string): void {
    if (state.notes.length >= GUEST_LIMITS.MAX_NOTES) return;
    const d = p.createNullObj() as GuestNote;
    d.code = code;
    d.message = p.strSlice(p.StringC(message), 0, 300);
    if (nodeId !== undefined) d.nodeId = nodeId;
    p.arrPush(state.notes, d);
  }

  function pushBoundedText(out: any[], text: string): void {
    const remaining = MAX_FRAME_TEXT_CHARS - state.frameTextChars;
    const limit = MAX_TEXT_NODE_CHARS < remaining ? MAX_TEXT_NODE_CHARS : remaining;
    if (text.length > limit) {
      if (!state.textLimitNoted) {
        state.textLimitNoted = true;
        note(
          "TREE_LIMIT",
          "Text content exceeded limit (" + MAX_TEXT_NODE_CHARS + " chars/node, " + MAX_FRAME_TEXT_CHARS + " chars/frame)",
        );
      }
      if (limit <= 0) return;
      let end = limit;
      const lastCode = p.strCode(text, end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
      if (end <= 0) return;
      const clipped = p.strSlice(text, 0, end);
      state.frameTextChars += clipped.length;
      p.arrPush(out, clipped);
      return;
    }
    state.frameTextChars += text.length;
    p.arrPush(out, text);
  }

  function isElementOrElementArray(val: any, depth: number): boolean {
    if (val === null || val === undefined || typeof val !== "object" || depth > 4) return false;
    if (p.hasOwn(val, "$el") && val.$el === true) return true;
    if (p.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (isElementOrElementArray(val[i], depth + 1)) return true;
      }
    }
    return false;
  }

  function makeV2NodeId(path: string): string {
    const base = path.length <= 63 ? path : "nh_" + helpers.fnvHex(path);
    if (!p.hasOwn(state.usedV2NodeIds, base)) {
      state.usedV2NodeIds[base] = true;
      return base;
    }
    let suffix = 1;
    while (true) {
      const tail = "_" + p.StringC(suffix);
      const cand = p.strSlice(base, 0, 64 - tail.length) + tail;
      if (!p.hasOwn(state.usedV2NodeIds, cand)) {
        state.usedV2NodeIds[cand] = true;
        return cand;
      }
      suffix++;
    }
  }

  function makeV2HandlerId(nodeId: string, evName: string): string {
    const direct = nodeId + ":" + evName;
    const base = direct.length <= 64 ? direct : "ev_" + helpers.fnvHex(direct);
    if (!p.hasOwn(state.v2Building, base)) return base;
    let suffix = 1;
    while (true) {
      const tail = "_" + p.StringC(suffix);
      const cand = p.strSlice(base, 0, 64 - tail.length) + tail;
      if (!p.hasOwn(state.v2Building, cand)) return cand;
      suffix++;
    }
  }

  function formatV2KeySegment(key: string): string {
    return p.reTest(SAFE_KEY_SEG_RE, key) ? "k_" + key : "kh_" + helpers.fnvHex(key);
  }

  function serializeV2Props(
    props: Record<string, any>,
    tag: string,
    nodeId: string,
    isComponent: boolean,
    depth: number,
  ): {
    p: Record<string, any> | null;
    e: Record<string, string> | null;
    s: Record<string, any[]> | null;
  } {
    let outProps: Record<string, any> | null = null;
    let ev: Record<string, string> | null = null;
    let slots: Record<string, any[]> | null = null;
    const keys = p.ownKeys(props);

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k === "key" || k === "children") continue;
      const v = props[k];
      if (v === undefined) continue;
      const t = typeof v;

      if (t === "function") {
        const name = events.eventName(k);
        if (name === null) {
          note("PROP_DROPPED", "<" + tag + '>: function prop "' + k + '" is not an event handler', nodeId);
          continue;
        }
        if (!events.isAllowedEventName(name)) {
          note("PROP_DROPPED", 'Dropped disallowed event "' + k + '" on <' + tag + ">", nodeId);
          continue;
        }
        if (state.v2HandlerCount >= GUEST_LIMITS.MAX_HANDLERS) {
          if (!state.handlerLimitNoted) {
            state.handlerLimitNoted = true;
            note("TREE_LIMIT", "Event handler count exceeded limit (" + GUEST_LIMITS.MAX_HANDLERS + ")", nodeId);
          }
          continue;
        }
        state.v2HandlerCount++;
        const handlerId = makeV2HandlerId(nodeId, name);
        state.v2Building[handlerId] = { fn: v, nodeId, evName: name };
        if (ev === null) ev = p.createNullObj();
        ev[name] = handlerId;
      } else if (isComponent && isElementOrElementArray(v, 0)) {
        if (!p.reTest(SAFE_SLOT_RE, k) || k === "__proto__" || k === "constructor" || k === "prototype") {
          note("PROP_DROPPED", "<" + tag + '>: invalid slot prop name "' + k + '"', nodeId);
          continue;
        }
        const slotOut: any[] = [];
        emit(v, nodeId + ":s_" + k, slotOut, depth + 1, false);
        if (slots === null) slots = p.createNullObj();
        slots[k] = slotOut;
      } else if (v && typeof v === "object" && p.hasOwn(v, "$evt") && v.$evt === true) {
        if (outProps === null) outProps = p.createNullObj();
        outProps[k] = p.StringC(v);
      } else if (t === "string" || t === "boolean" || v === null) {
        if (outProps === null) outProps = p.createNullObj();
        outProps[k] = v;
      } else if (t === "number") {
        if (p.isFiniteNum(v)) {
          if (outProps === null) outProps = p.createNullObj();
          outProps[k] = v;
        }
      } else if (p.isArray(v)) {
        const cleanArr: any[] = [];
        let ok = true;
        for (let j = 0; j < v.length; j++) {
          const item = v[j];
          const it = typeof item;
          if (it === "string" || it === "boolean" || item === null) {
            p.arrPush(cleanArr, item);
          } else if (it === "number" && p.isFiniteNum(item)) {
            p.arrPush(cleanArr, item);
          } else {
            ok = false;
            break;
          }
        }
        if (ok) {
          if (outProps === null) outProps = p.createNullObj();
          outProps[k] = cleanArr;
        } else if (isComponent) {
          const jsonVal = helpers.cloneBoundedJsonValue(v, 0, { count: 0 });
          if (jsonVal !== undefined && helpers.safeJsonStringify(jsonVal).length <= MAX_JSON_PROP_CHARS) {
            if (outProps === null) outProps = p.createNullObj();
            outProps[k] = jsonVal;
          } else {
            note("PROP_DROPPED", "<" + tag + '>: array prop "' + k + '" exceeded JSON bounds or contained invalid items', nodeId);
          }
        } else {
          note("PROP_DROPPED", "<" + tag + '>: non-primitive array prop "' + k + '" dropped', nodeId);
        }
      } else if (k === "style" && v && t === "object" && !p.hasOwn(v, "$el") && !p.isArray(v)) {
        const sKeys = p.ownKeys(v);
        if (sKeys.length > 256) {
          note("PROP_DROPPED", "<" + tag + '>: style prop exceeded 256 keys and was dropped', nodeId);
          continue;
        }
        const cleanStyle = p.createNullObj();
        let keptStyle = 0;
        for (let si = 0; si < sKeys.length; si++) {
          const sk = sKeys[si]!;
          if (sk === "__proto__" || sk === "constructor" || sk === "prototype") continue;
          const sv = v[sk];
          if (typeof sv === "string" || (typeof sv === "number" && p.isFiniteNum(sv))) {
            cleanStyle[sk] = sv;
            keptStyle++;
          }
        }
        if (keptStyle > 0) {
          if (outProps === null) outProps = p.createNullObj();
          outProps.style = cleanStyle;
        }
      } else if (isComponent && v && t === "object" && !p.hasOwn(v, "$el")) {
        const jsonVal = helpers.cloneBoundedJsonValue(v, 0, { count: 0 });
        if (jsonVal !== undefined && helpers.safeJsonStringify(jsonVal).length <= MAX_JSON_PROP_CHARS) {
          if (outProps === null) outProps = p.createNullObj();
          outProps[k] = jsonVal;
        } else {
          note("PROP_DROPPED", "<" + tag + '>: object prop "' + k + '" is not a valid V2 prop', nodeId);
        }
      } else {
        note("PROP_DROPPED", "<" + tag + '>: object prop "' + k + '" is not a valid V2 prop', nodeId);
      }
    }

    return { p: outProps, e: ev, s: slots };
  }

  function emit(
    node: any,
    path: string,
    out: any[],
    depth: number,
    keyAppliedByParent = false,
  ): void {
    if (node == null || typeof node === "boolean") return;
    if (typeof node === "string") {
      pushBoundedText(out, node);
      return;
    }
    if (typeof node === "number") {
      pushBoundedText(out, p.StringC(node));
      return;
    }
    if (depth > MAX_VNODE_DEPTH) throw new p.ErrorC("UI tree is too deep");
    if (p.isArray(node)) {
      const used = p.createNullObj();
      for (let i = 0; i < node.length; i++) {
        const child = node[i];
        const hasKey = child != null && typeof child === "object" && p.hasOwn(child, "$el") && child.$el === true && child.key != null;
        let seg = hasKey ? formatV2KeySegment(child.key) : "n" + p.StringC(i);
        if (used[seg] === true) {
          note("DUPLICATE_KEY", 'Duplicate sibling key "' + p.strSlice(p.StringC(child && child.key), 0, 60) + '"');
          seg = "n" + p.StringC(i);
        }
        used[seg] = true;
        const childPath = path ? path + ":" + seg : seg;
        emit(child, childPath, out, depth + 1, true);
      }
      return;
    }
    if (typeof node === "object" && p.hasOwn(node, "$evt") && node.$evt === true) {
      pushBoundedText(out, p.StringC(node));
      return;
    }
    if (typeof node !== "object" || !p.hasOwn(node, "$el") || node.$el !== true) {
      throw new p.ErrorC("Objects are not valid as a UI child");
    }
    if (++state.nodeCount > MAX_VNODE_COUNT) throw new p.ErrorC("UI tree is too large");

    let effPath = path;
    if (!keyAppliedByParent && node.key != null) {
      const seg = formatV2KeySegment(node.key);
      effPath = effPath ? effPath + ":" + seg : seg;
    }

    const type = node.type;
    if (type === jsx.FRAGMENT) {
      emit(node.children, effPath, out, depth + 1, false);
      return;
    }

    if (type === jsx.ERROR_BOUNDARY) {
      const savedLen = out.length;
      const savedEffLen = state.pendingEffects.length;
      try {
        emit(node.children, effPath + ":eb", out, depth + 1, false);
      } catch (err: any) {
        out.length = savedLen;
        state.pendingEffects.length = savedEffLen;
        const fb = p.hasOwn(node.props, "fallback") ? node.props.fallback : null;
        const fbNode = typeof fb === "function" ? fb(err) : fb;
        if (fbNode != null) {
          emit(fbNode, effPath + ":eb_fb", out, depth + 1, false);
        }
      }
      return;
    }

    if (type && typeof type === "object" && p.hasOwn(type, "$ctxProvider") && type.$ctxProvider === true) {
      const ctxObj: ContextObj = type._ctx;
      const val = p.hasOwn(node.props, "value") ? node.props.value : ctxObj._defaultValue;
      p.arrPush(ctxObj._stack, val);
      try {
        emit(node.children, effPath, out, depth + 1, false);
      } finally {
        p.arrPop(ctxObj._stack);
      }
      return;
    }
    if (type && typeof type === "object" && p.hasOwn(type, "$ctxConsumer") && type.$ctxConsumer === true) {
      const ctxObj: ContextObj = type._ctx;
      const stack = ctxObj._stack;
      const val = stack.length > 0 ? stack[stack.length - 1] : ctxObj._defaultValue;
      const renderFn = node.children.length === 1 ? node.children[0] : null;
      if (typeof renderFn === "function") {
        emit(renderFn(val), effPath + ":c", out, depth + 1, false);
      }
      return;
    }

    if (jsx.isCallableComponent(type)) {
      let actualType = type;
      let memoCompare: ((prev: any, next: any) => boolean) | null = null;
      let isForwardRef = false;
      if (typeof actualType === "object" && p.hasOwn(actualType, "$memo") && actualType.$memo === true) {
        memoCompare = actualType.compare;
        actualType = actualType.type;
      }
      if (typeof actualType === "object" && p.hasOwn(actualType, "$fwd") && actualType.$fwd === true) {
        isForwardRef = true;
        actualType = actualType.render;
      }
      if (typeof actualType !== "function") {
        throw new p.ErrorC("Invalid component type");
      }

      const name = actualType.displayName || actualType.name || "";
      let inst = p.mapGet(state.instances, effPath);
      const sameType =
        inst !== undefined &&
        (inst.ver === state.codeVersion ? inst.type === type : name.length > 0 && inst.name === name);
      if (!sameType) {
        if (inst) hooks.unmount(inst);
        inst = { type, name, ver: state.codeVersion, hooks: [], gen: state.gen, unmounted: false };
        p.mapSet(state.instances, effPath, inst);
      } else {
        inst!.type = type;
        inst!.ver = state.codeVersion;
      }
      inst!.gen = state.gen;

      const props: Record<string, any> = {};
      const pks = p.ownKeys(node.props);
      let forwardedRef: any = null;
      for (let i = 0; i < pks.length; i++) {
        const k = pks[i]!;
        if (k === "key") continue;
        if (isForwardRef && k === "ref") {
          forwardedRef = node.props[k];
          continue;
        }
        props[k] = node.props[k];
      }
      if (node.children.length > 0) {
        props.children = node.children.length === 1 ? node.children[0] : node.children;
      }

      let res: any;
      if (
        memoCompare &&
        inst!.memoProps != null &&
        inst!.memoResult !== undefined &&
        memoCompare(inst!.memoProps, props)
      ) {
        res = inst!.memoResult;
        const nextPath = effPath ? effPath + ":r" : "r";
        emit(res, nextPath, out, depth + 1, false);
        return;
      }

      const prevCur = state.cur;
      const prevIdx = state.hookIdx;
      const prevRendering = state.isRenderingComponent;
      const savedEffStart = state.pendingEffects.length;
      state.cur = inst!;
      state.isRenderingComponent = true;
      let renderPasses = 0;
      try {
        do {
          state.renderPhaseUpdate = false;
          state.hookIdx = 0;
          state.pendingEffects.length = savedEffStart;
          res = isForwardRef ? actualType(props, forwardedRef) : actualType(props);
          if (++renderPasses > GUEST_LIMITS.MAX_RENDER_PASSES) {
            throw new p.ErrorC("Too many re-renders. React limits the number of renders to prevent an infinite loop.");
          }
        } while (state.renderPhaseUpdate);
        if (inst!.hooks.length > state.hookIdx) {
          for (let hi = state.hookIdx; hi < inst!.hooks.length; hi++) {
            if (inst!.hooks[hi]!.kind === "effect") {
              try {
                hooks.runCleanup(inst!.hooks[hi]!);
              } catch {
                // Ignore cleanup error during hook truncation.
              }
            }
          }
          inst!.hooks.length = state.hookIdx;
        }
      } finally {
        state.cur = prevCur;
        state.hookIdx = prevIdx;
        state.isRenderingComponent = prevRendering;
      }

      if (memoCompare) {
        inst!.memoProps = props;
        inst!.memoResult = res;
      }

      const parentEffects = p.arrSlice(state.pendingEffects, savedEffStart);
      state.pendingEffects.length = savedEffStart;
      const nextPath = effPath ? effPath + ":r" : "r";
      emit(res, nextPath, out, depth + 1, false);
      for (let ei = 0; ei < parentEffects.length; ei++) {
        p.arrPush(state.pendingEffects, parentEffects[ei]!);
      }
      return;
    }

    const isComponent = typeof type !== "string";
    const tag = isComponent
      ? type && typeof type === "object" && p.hasOwn(type, "$host") && typeof type.$host === "string"
        ? type.$host
        : "?"
      : type;
    const nodeId = makeV2NodeId(effPath || "n0");

    const prevTag = p.mapGet(state.prevHostTags, nodeId);
    if (prevTag !== undefined && prevTag !== tag) {
      hooks.unmountSubtree(nodeId);
    }
    p.mapSet(state.nextHostTags, nodeId, tag);

    const c: any[] = [];
    emit(node.children, nodeId, c, depth + 1, false);
    const ser = serializeV2Props(node.props, tag, nodeId, isComponent, depth);
    const el = p.createNullObj();
    el.id = nodeId;
    el.tag = tag;
    if (ser.p !== null) el.props = ser.p;
    if (ser.s !== null) el.slots = ser.s;
    if (ser.e !== null) el.events = ser.e;
    if (c.length > 0) el.children = c;
    p.arrPush(out, el);
  }

  function renderTree(): Record<string, any> {
    if (!state.root) throw new p.ErrorC("Nothing loaded");
    let out: any[] = [];
    let loops = 0;
    const prevInstancesGen = state.gen;
    try {
      do {
        state.dirty = false;
        state.cur = null;
        state.hookIdx = 0;
        state.gen++;
        state.v2Building = p.createNullObj();
        state.v2HandlerCount = 0;
        state.handlerLimitNoted = false;
        state.usedV2NodeIds = p.createNullObj();
        state.nextHostTags = new p.MapC<string, string>();
        state.pendingEffects = [];
        state.nodeCount = 0;
        state.frameTextChars = 0;
        state.textLimitNoted = false;
        state.notes = [];
        state.semanticValues = p.createNullObj();
        state.semanticCount = 0;
        state.colorSchemeUsed = false;
        out = [];
        state.origin = "render";
        emit([jsx.h(state.root, null)], "", out, 0, false);
        state.origin = "none";
        hooks.sweep();
        p.mapClear(state.prevHostTags);
        p.mapForEach(state.nextHostTags, (tagVal, path) => p.mapSet(state.prevHostTags, path, tagVal));
        hooks.flushEffects();
      } while (state.dirty && ++loops < 10);
      if (state.dirty && loops >= 10) {
        throw new p.ErrorC("Too many re-renders triggered by effects.");
      }
    } catch (e) {
      state.cur = null;
      state.isRenderingComponent = false;
      state.renderPhaseUpdate = false;
      state.root = state.goodRoot;
      state.origin = "none";
      state.v2Building = p.createNullObj();
      state.v2HandlerCount = 0;
      state.usedV2NodeIds = p.createNullObj();
      state.pendingEffects = [];
      const failedNew: string[] = [];
      p.mapForEach(state.instances, (inst, path) => {
        if (inst.gen > prevInstancesGen && inst.hooks.length === 0) p.arrPush(failedNew, path);
      });
      for (let i = 0; i < failedNew.length; i++) p.mapDelete(state.instances, failedNew[i]!);
      throw e;
    }
    state.goodRoot = state.root;
    state.v2Handlers = state.v2Building;
    let hasTouchedLocalState = false;
    p.mapForEach(state.instances, (inst) => {
      if (hasTouchedLocalState) return;
      for (let i = 0; i < inst.hooks.length; i++) {
        if (inst.hooks[i]!.kind === "state" && inst.hooks[i]!.touched === true) {
          hasTouchedLocalState = true;
          return;
        }
      }
    });
    const frame = p.createNullObj();
    frame.revision = ++state.frameSeq;
    frame.root = out;
    frame.usesColorScheme = state.colorSchemeUsed;
    frame.hasTouchedLocalState = hasTouchedLocalState;
    if (state.notes.length > 0) frame.diagnostics = state.notes;
    if (state.semanticCount > 0) frame.semanticValues = state.semanticValues;
    return frame;
  }

  return { renderTree };
}
