/**
 * Hardened micro-React guest runtime executed inside QuickJS (compiled to ES2020 IIFE
 * by `scripts/build.mjs` and verified byte-for-byte against drift in unit tests).
 *
 * Security & correctness invariants:
 * - Captures primordials before any untrusted author code runs and (under `lockdown: true`
 *   in QuickJS) guards native allocation/CPU builtins (`Array.prototype.join/sort/...`,
 *   `String.prototype.repeat/pad*`, `ArrayBuffer`/`TypedArray`), locks down `eval`/`Function`,
 *   and deep-freezes built-in prototypes & runtime globals.
 * - Host bridge bindings (`__log`, `__now`, `__enter`, `__denied`, `__sharedOp`, etc.)
 *   are pulled off `globalThis` and deleted immediately at startup.
 * - Host-only entry points (`__load`, `__render`, `__dispatch`, `__tick`, `__unmount`,
 *   `__describeError`, `__registerModules`, etc.) are guarded by host-armed `__enter`.
 * - Strict event allowlist & origin tiering: ONLY allowlisted user-gesture events (`click`,
 *   `submit`, `change`, `input`, etc.) with `isTrusted !== false` run with `origin === "event"`;
 *   passive UI events (`focus`, `blur`, `mouseEnter`, `mouseLeave`, `scroll`) run with
 *   `origin === "ui_passive"` (local `useState` only); auto-firing lifecycle events (`onLoad`,
 *   `onError`, `onAnimation*`, `onTransition*`, `onToggle`, `*Capture`) are stripped.
 * - Author modules execute in `"use strict"` mode (no `with (__scope)`), supporting `var`
 *   components, host-preloaded CDN/virtual `require()`, and reserved JS globals (`Map`/`Set`
 *   never clobbered by catalog components `<Map>`/`<Set>`).
 * - Full micro-React 18/19 primitives: `useState`, `useReducer`, `useMemo`, `useCallback`,
 *   `useRef`, `useEffect`, `useLayoutEffect`, `useId`, `createContext`/`useContext`,
 *   `forwardRef`, `memo`, `Children`, `cloneElement`, `isValidElement`, `StrictMode`,
 *   `ErrorBoundary`, `useSemanticValue`, and `react/jsx-runtime` (`jsx`/`jsxs`).
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import {
  MAX_FRAME_TEXT_CHARS,
  MAX_JSON_PROP_CHARS,
  MAX_JSON_PROP_DEPTH,
  MAX_JSON_PROP_NODES,
  MAX_SNAPSHOT_BYTES,
  MAX_TEXT_NODE_CHARS,
  MAX_VNODE_COUNT,
  MAX_VNODE_DEPTH,
} from "@sprout/protocol";

export interface GuestGlobal {
  __log?: (level: string, message: string) => void;
  __now?: () => number;
  __enter?: (name: string) => number;
  __registerEntry?: (name: string, fn: (...args: any[]) => any) => void;
  __denied?: (what: string, origin: string, detail: string) => void;
  __chatDraft?: (text: string) => void;
  __openLink?: (url: string) => void;
  __hostInvoke?: (action: string, paramsJson: string) => void;
  __endEvent?: () => void;
  __sharedOp?: (opJson: string) => string;
  __memoryLimit?: number;
  [key: string]: any;
}

export interface InstallGuestRuntimeOptions {
  /**
   * When true (set by `src/guest/entry.ts` inside QuickJS), installs native builtin
   * DoS/allocation guards, locks down `eval`/`Function`, and deep-freezes JS intrinsics.
   * Defaults to `false` so direct Node unit tests calling `installGuestRuntime(mockG)` do
   * not mutate the host Node realm's prototypes.
   */
  readonly lockdown?: boolean;
}

interface VElementObj {
  $el: true;
  type: any;
  props: Record<string, any>;
  key: string | null;
  children: any[];
}

interface HookSlot {
  kind: string;
  [key: string]: any;
}

interface ComponentInstance {
  type: any;
  name: string;
  ver: number;
  hooks: HookSlot[];
  gen: number;
  unmounted: boolean;
  memoProps?: Record<string, any> | null;
  memoChildren?: any[] | null;
  memoResult?: any;
}

interface TimerRecord {
  fn: (...args: any[]) => void;
  at: number;
  every: number;
  load: number;
  args: any[];
}

interface RafRecord {
  fn: (ts: number) => void;
  load: number;
}

interface V2HandlerEntry {
  fn: (...args: any[]) => any;
  nodeId: string;
  evName: string;
}

interface V2SharedPayload {
  kinds: Record<string, string>;
  snapshot: {
    seq: number;
    lockedStates: string[];
    states: Record<string, any>;
  };
  pendingStates: string[];
  writableStates: string[];
  advanceableTargets: Record<string, string[]>;
  lastErrors: Record<string, string>;
  conflicts: Record<string, any>;
}

interface ContextObj<T = any> {
  $ctx: true;
  _defaultValue: T;
  _stack: T[];
  Provider: { $ctxProvider: true; _ctx: ContextObj<T> };
  Consumer: { $ctxConsumer: true; _ctx: ContextObj<T> };
}

export function installGuestRuntime(
  G: GuestGlobal,
  opts: InstallGuestRuntimeOptions = {},
): void {
  const doLockdown = opts.lockdown === true;

  // ---- capture primordials before any untrusted code executes ---------------
  const rApply = Reflect.apply;
  const rConstruct = Reflect.construct;
  const defineProp = Object.defineProperty;
  const getOwnDesc = Object.getOwnPropertyDescriptor;
  const getProtoOf = Object.getPrototypeOf;
  const freeze = Object.freeze;
  const objectIs = Object.is;
  const createObj = Object.create;
  const ownKeys = Object.keys;
  const hasOwnFn = Object.prototype.hasOwnProperty;
  const hasOwn = (o: any, k: string): boolean => o != null && rApply(hasOwnFn, o, [k]);
  const createNullObj = (): Record<string, any> => createObj(null);

  const jsonParse = JSON.parse;
  const jsonStringify = JSON.stringify;
  const isArray = Array.isArray;
  const arrPushFn = Array.prototype.push;
  const arrPopFn = Array.prototype.pop;
  const arrJoinFn = Array.prototype.join;
  const arrSliceFn = Array.prototype.slice;
  const arrPush = <T>(arr: T[], item: T): void => {
    rApply(arrPushFn, arr, [item]);
  };
  const arrPop = <T>(arr: T[]): T | undefined => rApply(arrPopFn, arr, []);
  const arrJoin = (arr: readonly string[], sep: string): string => rApply(arrJoinFn, arr, [sep]);
  const arrSlice = <T>(arr: readonly T[], start?: number, end?: number): T[] =>
    end === undefined ? rApply(arrSliceFn, arr, [start ?? 0]) : rApply(arrSliceFn, arr, [start ?? 0, end]);

  const StringC = String;
  const NumberC = Number;
  const isFiniteNum = Number.isFinite;
  const ErrorC = Error;
  const RangeErrorC = RangeError;
  const TypeErrorC = TypeError;
  const FunctionC = Function;
  const MapC = Map;
  const mGet = MapC.prototype.get;
  const mSet = MapC.prototype.set;
  const mDelete = MapC.prototype.delete;
  const mClear = MapC.prototype.clear;
  const mForEach = MapC.prototype.forEach;
  const mSizeGetter = getOwnDesc(MapC.prototype, "size")!.get!;
  const mapGet = <K, V>(m: Map<K, V>, k: K): V | undefined => rApply(mGet, m, [k]);
  const mapSet = <K, V>(m: Map<K, V>, k: K, v: V): void => {
    rApply(mSet, m, [k, v]);
  };
  const mapDelete = <K, V>(m: Map<K, V>, k: K): void => {
    rApply(mDelete, m, [k]);
  };
  const mapClear = <K, V>(m: Map<K, V>): void => {
    rApply(mClear, m, []);
  };
  const mapForEach = <K, V>(m: Map<K, V>, fn: (v: V, k: K) => void): void => {
    rApply(mForEach, m, [fn]);
  };
  const mapSize = <K, V>(m: Map<K, V>): number => rApply(mSizeGetter, m, []);
  const mapFirstKey = <K, V>(m: Map<K, V>): K | undefined => {
    let first: K | undefined;
    let found = false;
    mapForEach(m, (_v, k) => {
      if (!found) {
        found = true;
        first = k;
      }
    });
    return first;
  };

  const sSlice = StringC.prototype.slice;
  const sCharCodeAt = StringC.prototype.charCodeAt;
  const sToLower = StringC.prototype.toLowerCase;
  const sStartsWith = StringC.prototype.startsWith;
  const reTestFn = RegExp.prototype.test;
  const reTest = (re: RegExp, s: string): boolean => rApply(reTestFn, re, [s]);

  const strSlice = (s: string, a: number, b?: number): string =>
    b === undefined ? rApply(sSlice, s, [a]) : rApply(sSlice, s, [a, b]);
  const strCode = (s: string, idx: number): number => rApply(sCharCodeAt, s, [idx]);
  const strLower = (s: string): string => rApply(sToLower, s, []);
  const strStartsWith = (s: string, p: string): boolean => rApply(sStartsWith, s, [p]);

  // ---- pull & delete host bindings off globalThis immediately ---------------
  const hostLog = G.__log;
  delete G.__log;
  const hostNow = G.__now;
  delete G.__now;
  const hostEnter = G.__enter;
  delete G.__enter;
  const hostRegisterEntry = G.__registerEntry;
  delete G.__registerEntry;
  const hostDenied = G.__denied;
  delete G.__denied;
  const hostChatDraft = G.__chatDraft;
  delete G.__chatDraft;
  const hostOpenLink = G.__openLink;
  delete G.__openLink;
  const hostInvoke = G.__hostInvoke;
  delete G.__hostInvoke;
  const hostEndEvent = G.__endEvent;
  delete G.__endEvent;
  const hostSharedOp = G.__sharedOp;
  delete G.__sharedOp;
  const rawMemLimit = G.__memoryLimit;
  delete G.__memoryLimit;

  if (typeof hostLog !== "function" || typeof hostNow !== "function" || typeof hostEnter !== "function") {
    throw new ErrorC("sprout guest runtime: __log, __now, and __enter are required");
  }

  const MEMORY_LIMIT_BYTES =
    typeof rawMemLimit === "number" && isFiniteNum(rawMemLimit) && rawMemLimit >= 1024 * 1024
      ? rawMemLimit
      : 32 * 1024 * 1024;
  const MAX_SINGLE_BUFFER_BYTES = Math.min(4 * 1024 * 1024, Math.floor(MEMORY_LIMIT_BYTES / 2));
  const MAX_INVOCATION_ALLOC_BYTES = Math.min(16 * 1024 * 1024, Math.floor(MEMORY_LIMIT_BYTES / 2));
  const MAX_NATIVE_ARRAY_OP_LEN = 200_000;
  const MAX_NATIVE_STRING_OP_LEN = 4_194_304;
  let trackedAllocBytes = 0;

  function chargeAlloc(bytes: number): void {
    if (!isFiniteNum(bytes) || bytes < 0) return;
    if (bytes > MAX_SINGLE_BUFFER_BYTES) {
      throw new RangeErrorC("Memory limit exceeded: single allocation too large");
    }
    trackedAllocBytes += bytes;
    if (trackedAllocBytes > MAX_INVOCATION_ALLOC_BYTES) {
      throw new RangeErrorC("Memory limit exceeded");
    }
  }

  // ---- Reserved ECMAScript globals that catalog components must NEVER clobber
  const RESERVED_GLOBALS: Record<string, true> = createNullObj();
  const reservedList = [
    "Object", "Function", "Array", "String", "Number", "Boolean", "Symbol", "BigInt",
    "Math", "Date", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
    "ReferenceError", "URIError", "EvalError", "JSON", "Promise", "Proxy", "Reflect",
    "Map", "Set", "WeakMap", "WeakSet", "ArrayBuffer", "SharedArrayBuffer", "DataView",
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
    "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
    "Intl", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController",
    "React", "Fragment", "ErrorBoundary",
  ];
  for (let i = 0; i < reservedList.length; i++) RESERVED_GLOBALS[reservedList[i]!] = true;

  // Map from native JS constructor reference (e.g., globalThis.Map) -> its global name ("Map"),
  // so `<Map center="SF" />` resolves to `{ $host: "Map" }` inside `h()` while `new Map()` keeps working!
  const reservedCtorToName = new MapC<any, string>();
  for (let i = 0; i < reservedList.length; i++) {
    const rName = reservedList[i]!;
    const rVal = G[rName];
    if (typeof rVal === "function") {
      mapSet(reservedCtorToName, rVal, rName);
    }
  }

  // ---- Safe JSON serializer (never invokes user `.toJSON()`) -----------------
  function safeJsonStringify(val: any, depth = 0): string {
    if (val === null || val === undefined) return "null";
    const t = typeof val;
    if (t === "string") return jsonStringify(val);
    if (t === "boolean") return val ? "true" : "false";
    if (t === "number") return isFiniteNum(val) ? StringC(val) : "null";
    if (depth > 128) throw new ErrorC("Guest reply serialization depth exceeded");
    if (isArray(val)) {
      const parts: string[] = [];
      for (let i = 0; i < val.length; i++) {
        arrPush(parts, safeJsonStringify(val[i], depth + 1));
      }
      return "[" + arrJoin(parts, ",") + "]";
    }
    if (t === "object") {
      const ks = ownKeys(val);
      const parts: string[] = [];
      for (let i = 0; i < ks.length; i++) {
        const k = ks[i]!;
        const v = val[k];
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        arrPush(parts, jsonStringify(k) + ":" + safeJsonStringify(v, depth + 1));
      }
      return "{" + arrJoin(parts, ",") + "}";
    }
    return "null";
  }

  // ---- Core element markers -------------------------------------------------
  const FRAGMENT = freeze({ $frag: true });
  const ERROR_BOUNDARY = freeze({ $errBoundary: true });

  let origin = "none";
  let activeSourceNodeId: string | null = null;

  function denied(what: string, detail?: string): void {
    if (typeof hostDenied === "function") {
      hostDenied(what, origin, strSlice(StringC(detail || ""), 0, 200));
    } else {
      hostLog!("warn", what + " blocked from " + origin + ": only user event handlers may perform this action");
    }
  }

  function entry(name: string, fn: (...args: any[]) => any): void {
    const guarded = function (a?: any, b?: any, c?: any, d?: any, e?: any, f?: any): any {
      if (hostEnter!(name) !== 1) throw new ErrorC(name + " is host-only");
      trackedAllocBytes = 0;
      origin = "none";
      activeSourceNodeId = null;
      try {
        return fn(a, b, c, d, e, f);
      } finally {
        origin = "none";
        activeSourceNodeId = null;
      }
    };
    if (typeof hostRegisterEntry === "function") {
      hostRegisterEntry(name, guarded);
    } else {
      defineProp(G, name, {
        value: guarded,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
  }

  // ---- deterministic FNV-1a 64-bit hex (two 32-bit lanes, zero BigInt) ------
  const HEX = "0123456789abcdef";
  function toHex8(n: number): string {
    let out = "";
    for (let shift = 28; shift >= 0; shift -= 4) {
      out += strSlice(HEX, (n >>> shift) & 0xf, ((n >>> shift) & 0xf) + 1);
    }
    return out;
  }
  function fnvHex(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < input.length; i++) {
      const c = strCode(input, i);
      h1 ^= c;
      h1 = (h1 + (h1 << 1) + (h1 << 4) + (h1 << 7) + (h1 << 8) + (h1 << 24)) >>> 0;
      h2 ^= (c + i) & 0xffff;
      h2 = (h2 + (h2 << 1) + (h2 << 4) + (h2 << 7) + (h2 << 8) + (h2 << 24)) >>> 0;
    }
    return toHex8(h1) + toHex8(h2);
  }

  // ---- Safe getter-free error inspector (closes P0-1 & multi-MB bomb) -------
  function readSafeStringDataProp(obj: any, prop: string, maxLen: number): string | undefined {
    let curObj: any = obj;
    for (let hop = 0; hop < 4 && curObj != null; hop++) {
      const desc = getOwnDesc(curObj, prop);
      if (desc) {
        if ("value" in desc && typeof desc.value === "string") {
          return strSlice(desc.value, 0, maxLen);
        }
        return undefined;
      }
      curObj = getProtoOf(curObj);
    }
    return undefined;
  }

  entry("__describeError", (err: any) => {
    const out = createNullObj();
    if (err === null || err === undefined) {
      out.message = StringC(err);
      return safeJsonStringify(out);
    }
    const t = typeof err;
    if (t === "string") {
      out.message = strSlice(err, 0, 2048);
      return safeJsonStringify(out);
    }
    if (t === "number" || t === "boolean") {
      out.message = StringC(err);
      return safeJsonStringify(out);
    }
    if (t === "object") {
      const name = readSafeStringDataProp(err, "name", 64);
      const msg = readSafeStringDataProp(err, "message", 2048);
      const stack = readSafeStringDataProp(err, "stack", 8192);
      if (msg !== undefined) {
        out.message = (name || "Error") + ": " + msg;
      } else if (name !== undefined) {
        out.message = name;
      } else {
        // Bounded plain own-data-property summary (ZERO getters invoked!)
        const ks = ownKeys(err);
        const parts: string[] = [];
        const maxKeys = ks.length < 8 ? ks.length : 8;
        for (let i = 0; i < maxKeys; i++) {
          const k = ks[i]!;
          const d = getOwnDesc(err, k);
          if (!d || !("value" in d)) {
            arrPush(parts, jsonStringify(k) + ":<getter>");
          } else {
            const v = d.value;
            const vt = typeof v;
            if (vt === "string") arrPush(parts, jsonStringify(k) + ":" + jsonStringify(strSlice(v, 0, 128)));
            else if (vt === "number" || vt === "boolean" || v === null) arrPush(parts, jsonStringify(k) + ":" + StringC(v));
            else arrPush(parts, jsonStringify(k) + ":<" + vt + ">");
          }
        }
        out.message = "Error: {" + arrJoin(parts, ",") + (ks.length > maxKeys ? ",..." : "") + "}";
      }
      if (stack !== undefined) out.stack = stack;
      return safeJsonStringify(out);
    }
    out.message = "Error: <" + t + ">";
    return safeJsonStringify(out);
  });

  // ---- micro-React state ----------------------------------------------------
  const instances = new MapC<string, ComponentInstance>();
  const prevHostTags = new MapC<string, string>();
  let nextHostTags = new MapC<string, string>();
  const registeredHostComponents: Record<string, any> = createNullObj();

  let v2Handlers: Record<string, V2HandlerEntry> = createNullObj();
  let v2Building: Record<string, V2HandlerEntry> = createNullObj();
  let v2HandlerCount = 0;
  let usedV2NodeIds: Record<string, true> = createNullObj();

  let root: any = null;
  let rootName = "";
  let goodRoot: any = null;
  let cur: ComponentInstance | null = null;
  let hookIdx = 0;
  let isRenderingComponent = false;
  let renderPhaseUpdate = false;
  let dirty = false;
  let gen = 0;
  let pendingEffects: HookSlot[] = [];
  let nodeCount = 0;
  let codeVersion = 0;
  let frameSeq = 0;
  let idCounter = 0;
  let notes: Array<{ code: string; message: string; nodeId?: string }> = [];
  let semanticValues: Record<string, any> = createNullObj();
  let semanticCount = 0;
  let colorSchemeUsed = false;

  const MAX_NOTES = 16;
  const MAX_NODES = MAX_VNODE_COUNT;
  const MAX_DEPTH = MAX_VNODE_DEPTH;
  const MAX_HANDLERS = 2_048;
  const MAX_RENDER_PASSES = 25;
  const SHARED_MAX = MAX_SNAPSHOT_BYTES;
  const CHAT_TEXT_MAX = 4_000;
  const MAX_SEMANTIC_VALUES = 16;
  let frameTextChars = 0;
  let textLimitNoted = false;
  let handlerLimitNoted = false;

  function pushBoundedText(out: any[], text: string): void {
    const remaining = MAX_FRAME_TEXT_CHARS - frameTextChars;
    const limit = MAX_TEXT_NODE_CHARS < remaining ? MAX_TEXT_NODE_CHARS : remaining;
    if (text.length > limit) {
      if (!textLimitNoted) {
        textLimitNoted = true;
        note(
          "TREE_LIMIT",
          "Text content exceeded limit (" + MAX_TEXT_NODE_CHARS + " chars/node, " + MAX_FRAME_TEXT_CHARS + " chars/frame)",
        );
      }
      if (limit <= 0) return;
      let end = limit;
      const lastCode = strCode(text, end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
      if (end <= 0) return;
      const clipped = strSlice(text, 0, end);
      frameTextChars += clipped.length;
      arrPush(out, clipped);
      return;
    }
    frameTextChars += text.length;
    arrPush(out, text);
  }

  function note(code: string, message: string, nodeId?: string): void {
    if (notes.length >= MAX_NOTES) return;
    const d = createNullObj() as { code: string; message: string; nodeId?: string };
    d.code = code;
    d.message = strSlice(StringC(message), 0, 300);
    if (nodeId !== undefined) d.nodeId = nodeId;
    arrPush(notes, d);
  }

  // ---- JSX factory (`h`, `jsx`, `jsxs`, `cloneElement`, `isValidElement`) ---
  function resolveElementType(type: any): any {
    if (typeof type === "function") {
      const reservedName = mapGet(reservedCtorToName, type);
      if (reservedName !== undefined) {
        if (hasOwn(registeredHostComponents, reservedName)) {
          return registeredHostComponents[reservedName];
        }
        return freeze({ $host: reservedName });
      }
    }
    return type;
  }

  function h(type: any, props: Record<string, any> | null): VElementObj {
    const children: any[] = [];
    for (let i = 2; i < arguments.length; i++) {
      arrPush(children, arguments[i]);
    }
    const p = props && typeof props === "object" ? props : {};
    if (children.length === 0 && hasOwn(p, "children") && p.children !== undefined) {
      arrPush(children, p.children);
    }
    const keyVal = hasOwn(p, "key") && p.key != null ? StringC(p.key) : null;
    return {
      $el: true,
      type: resolveElementType(type),
      props: p,
      key: keyVal,
      children,
    };
  }

  function jsxFactory(type: any, props: Record<string, any> | null, key?: any): VElementObj {
    const p = props && typeof props === "object" ? props : {};
    const children: any[] = [];
    if (hasOwn(p, "children") && p.children !== undefined) {
      arrPush(children, p.children);
    }
    const resolvedKey =
      key !== undefined && key !== null
        ? StringC(key)
        : hasOwn(p, "key") && p.key != null
          ? StringC(p.key)
          : null;
    return {
      $el: true,
      type: resolveElementType(type),
      props: p,
      key: resolvedKey,
      children,
    };
  }

  function isValidElement(val: any): boolean {
    return val != null && typeof val === "object" && hasOwn(val, "$el") && val.$el === true;
  }

  function cloneElement(el: any, extraProps?: Record<string, any> | null): any {
    if (!isValidElement(el)) return el;
    const merged: Record<string, any> = {};
    const oldKs = ownKeys(el.props);
    for (let i = 0; i < oldKs.length; i++) {
      const k = oldKs[i]!;
      merged[k] = el.props[k];
    }
    let nextKey = el.key;
    if (extraProps && typeof extraProps === "object") {
      const newKs = ownKeys(extraProps);
      for (let i = 0; i < newKs.length; i++) {
        const k = newKs[i]!;
        if (k === "key") {
          nextKey = extraProps.key != null ? StringC(extraProps.key) : null;
        } else {
          merged[k] = extraProps[k];
        }
      }
    }
    let nextChildren = el.children;
    if (arguments.length > 2) {
      nextChildren = [];
      for (let i = 2; i < arguments.length; i++) arrPush(nextChildren, arguments[i]);
    } else if (extraProps && hasOwn(extraProps, "children") && extraProps.children !== undefined) {
      nextChildren = [extraProps.children];
    }
    return {
      $el: true,
      type: el.type,
      props: merged,
      key: nextKey,
      children: nextChildren,
    };
  }

  function flattenChildren(input: any, out: any[], depth = 0): void {
    if (input == null || typeof input === "boolean" || depth > MAX_DEPTH) return;
    if (isArray(input)) {
      for (let i = 0; i < input.length; i++) flattenChildren(input[i], out, depth + 1);
      return;
    }
    arrPush(out, input);
  }

  const Children = freeze({
    toArray(children: any): any[] {
      const out: any[] = [];
      flattenChildren(children, out, 0);
      return out;
    },
    map(children: any, fn: (child: any, idx: number) => any): any[] | null | undefined {
      if (children == null) return children;
      const flat: any[] = [];
      flattenChildren(children, flat, 0);
      const res: any[] = [];
      for (let i = 0; i < flat.length; i++) {
        const mapped = fn(flat[i], i);
        if (mapped != null) arrPush(res, mapped);
      }
      return res;
    },
    forEach(children: any, fn: (child: any, idx: number) => void): void {
      const flat: any[] = [];
      flattenChildren(children, flat, 0);
      for (let i = 0; i < flat.length; i++) fn(flat[i], i);
    },
    count(children: any): number {
      const flat: any[] = [];
      flattenChildren(children, flat, 0);
      return flat.length;
    },
    only(children: any): any {
      if (!isValidElement(children)) {
        throw new ErrorC("React.Children.only expected to receive a single React element child.");
      }
      return children;
    },
  });

  function forwardRef(render: (props: any, ref: any) => any): Record<string, any> {
    if (typeof render !== "function") {
      throw new TypeErrorC("forwardRef requires a render function");
    }
    return { $fwd: true, render, displayName: render.name || "ForwardRef" };
  }

  function shallowEqualProps(a: Record<string, any> | null | undefined, b: Record<string, any> | null | undefined): boolean {
    if (objectIs(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const ka = ownKeys(a);
    const kb = ownKeys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i]!;
      if (!hasOwn(b, k) || !objectIs(a[k], b[k])) return false;
    }
    return true;
  }

  function memo(type: any, compare?: (prev: any, next: any) => boolean): Record<string, any> {
    return {
      $memo: true,
      type,
      compare: typeof compare === "function" ? compare : shallowEqualProps,
      displayName: (type && (type.displayName || type.name)) || "Memo",
    };
  }

  function createContext<T>(defaultValue: T): ContextObj<T> {
    const ctxObj: ContextObj<T> = {
      $ctx: true,
      _defaultValue: defaultValue,
      _stack: [],
      Provider: null as any,
      Consumer: null as any,
    };
    ctxObj.Provider = freeze({ $ctxProvider: true, _ctx: ctxObj });
    ctxObj.Consumer = freeze({ $ctxConsumer: true, _ctx: ctxObj });
    return ctxObj;
  }

  function useContext<T>(ctxObj: ContextObj<T>): T {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    if (!ctxObj || typeof ctxObj !== "object" || !hasOwn(ctxObj, "$ctx") || ctxObj.$ctx !== true) {
      throw new TypeErrorC("useContext requires a Context object created by createContext");
    }
    const stack = ctxObj._stack;
    return stack.length > 0 ? stack[stack.length - 1]! : ctxObj._defaultValue;
  }

  // ---- standard React hooks -------------------------------------------------
  function runCleanup(s: HookSlot): void {
    const c = s.cleanup;
    s.cleanup = null;
    if (typeof c === "function") {
      const before = origin;
      origin = "effect";
      try {
        c();
      } finally {
        origin = before;
      }
    }
  }

  function slot(kind: string, make: () => Record<string, any>): HookSlot {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    const i = hookIdx++;
    let s = cur.hooks[i];
    if (!s || s.kind !== kind) {
      if (s && s.kind === "effect") {
        try {
          runCleanup(s);
        } catch {
          // Ignore cleanup errors when hook shape shifts during reload.
        }
      }
      s = make() as HookSlot;
      s.kind = kind;
      cur.hooks[i] = s;
    }
    return s;
  }

  function depsChanged(a: readonly any[] | null, b: readonly any[] | undefined): boolean {
    if (!a || !b || a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++) {
      if (!objectIs(a[i], b[i])) return true;
    }
    return false;
  }

  function signature(v: any): string {
    if (typeof v === "function") return "fn:" + StringC(v);
    try {
      return safeJsonStringify(v);
    } catch {
      return "?";
    }
  }

  function useReducer<S, A>(
    reducer: (state: S, action: A) => S,
    initArg: any,
    init?: (arg: any) => S,
  ): [S, (action: A) => void] {
    const owner = cur!;
    const s = slot("state", () => {
      const st: Record<string, any> = {
        v: init ? init(initArg) : initArg,
        reducer,
        sig: signature(initArg),
        ver: codeVersion,
        touched: false,
        owner,
      };
      st.set = (action: A) => {
        if (st.owner && st.owner.unmounted) return;
        const next = st.reducer(st.v, action);
        if (!objectIs(next, st.v)) {
          st.v = next;
          st.touched = true;
          if (isRenderingComponent && cur === st.owner) {
            renderPhaseUpdate = true;
          } else {
            dirty = true;
          }
        }
      };
      return st;
    });
    s.owner = owner;
    if (s.ver !== codeVersion) {
      s.ver = codeVersion;
      const sig = signature(initArg);
      if (sig !== s.sig) {
        s.sig = sig;
        if (!s.touched) s.v = init ? init(initArg) : initArg;
      }
    }
    s.reducer = reducer;
    return [s.v, s.set];
  }

  function stateReducer<S>(prev: S, action: S | ((p: S) => S)): S {
    return typeof action === "function" ? (action as (p: S) => S)(prev) : action;
  }

  function useState<S>(init: S | (() => S)): [S, (action: S | ((p: S) => S)) => void] {
    return useReducer(stateReducer, init, (v: any) => (typeof v === "function" ? v() : v));
  }

  function useMemo<T>(fn: () => T, deps?: readonly any[]): T {
    const s = slot("memo", () => ({ deps: null, v: undefined, ver: -1 }));
    if (s.ver !== codeVersion || depsChanged(s.deps, deps)) {
      s.v = fn();
      s.deps = deps ? arrSlice(deps) : null;
      s.ver = codeVersion;
    }
    return s.v;
  }

  function useCallback<T extends (...args: any[]) => any>(fn: T, deps?: readonly any[]): T {
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- micro-React useCallback forwards caller deps.
    return useMemo(() => fn, deps);
  }

  function useRef<T>(init: T): { current: T } {
    const s = slot("ref", () => ({
      ref: { current: init },
      init,
      sig: signature(init),
      ver: codeVersion,
    }));
    if (s.ver !== codeVersion) {
      s.ver = codeVersion;
      const sig = signature(init);
      if (sig !== s.sig) {
        s.sig = sig;
        if (objectIs(s.ref.current, s.init)) s.ref.current = init;
        s.init = init;
      }
    }
    return s.ref;
  }

  function useId(): string {
    const s = slot("id", () => ({ id: "sp_id_" + StringC(idCounter++) }));
    return s.id;
  }

  function useEffect(fn: () => void | (() => void), deps?: readonly any[]): void {
    const s = slot("effect", () => ({
      deps: null,
      pendingDeps: null,
      cleanup: null,
      fn: null,
      pendingFn: null,
      ran: false,
      queued: false,
    }));
    if (!s.ran || depsChanged(s.deps, deps)) {
      s.pendingFn = fn;
      s.pendingDeps = deps ? arrSlice(deps) : null;
      if (!s.queued) {
        s.queued = true;
        arrPush(pendingEffects, s);
      }
    }
  }

  function useLayoutEffect(fn: () => void | (() => void), deps?: readonly any[]): void {
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- micro-React useLayoutEffect forwards caller deps.
    useEffect(fn, deps);
  }

  function useTransition(): [boolean, (fn: () => void) => void] {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    return [false, (fn: () => void) => {
      if (typeof fn === "function") fn();
    }];
  }

  function useDeferredValue<T>(value: T): T {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    return value;
  }

  function useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T {
    const val = getSnapshot();
    const [, forceUpdate] = useState(0);
    useEffect(() => {
      if (typeof subscribe !== "function") return;
      return subscribe(() => forceUpdate((n) => n + 1));
    }, [subscribe]);
    return val;
  }

  function useSemanticValue(label: string, value: any): void {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    if (typeof label !== "string" || label.length === 0 || label.length > 64) return;
    if (label === "__proto__" || label === "constructor" || label === "prototype") return;
    if (!hasOwn(semanticValues, label) && semanticCount >= MAX_SEMANTIC_VALUES) return;
    const cloned = cloneBoundedJsonValue(value, 0, { count: 0 });
    if (cloned === undefined) return;
    if (!hasOwn(semanticValues, label)) semanticCount++;
    semanticValues[label] = cloned;
  }

  function flushEffects(): void {
    const list = pendingEffects;
    pendingEffects = [];
    const before = origin;
    origin = "effect";
    let firstErr: any = null;
    let hasErr = false;
    try {
      for (let i = 0; i < list.length; i++) {
        const s = list[i]!;
        s.queued = false;
        const fn = s.pendingFn;
        const nextDeps = s.pendingDeps;
        s.pendingFn = null;
        s.pendingDeps = null;
        try {
          runCleanup(s);
          s.deps = nextDeps;
          s.ran = true;
          if (typeof fn === "function") {
            s.cleanup = fn();
          }
        } catch (err) {
          if (!hasErr) {
            hasErr = true;
            firstErr = err;
          }
        }
      }
    } finally {
      origin = before;
    }
    if (hasErr) throw firstErr;
  }

  function unmount(inst: ComponentInstance): void {
    inst.unmounted = true;
    for (let i = 0; i < inst.hooks.length; i++) {
      if (inst.hooks[i]!.kind === "effect") {
        try {
          runCleanup(inst.hooks[i]!);
        } catch (err: any) {
          hostLog!("error", "effect cleanup: " + (err && err.message ? err.message : StringC(err)));
        }
      }
    }
  }

  function unmountSubtree(prefix: string): void {
    const matchPrefix = prefix + ":";
    const toRemove: string[] = [];
    mapForEach(instances, (_inst, p) => {
      if (p === prefix || strStartsWith(p, matchPrefix)) {
        arrPush(toRemove, p);
      }
    });
    for (let i = 0; i < toRemove.length; i++) {
      const p = toRemove[i]!;
      const inst = mapGet(instances, p);
      mapDelete(instances, p);
      if (inst) unmount(inst);
    }
  }

  function sweep(): void {
    const dead: string[] = [];
    mapForEach(instances, (inst, path) => {
      if (inst.gen !== gen) arrPush(dead, path);
    });
    for (let i = 0; i < dead.length; i++) {
      const p = dead[i]!;
      const inst = mapGet(instances, p);
      mapDelete(instances, p);
      if (inst) unmount(inst);
    }
  }

  // ---- context hooks (chatContext, reducedMotion, colorScheme) --------------
  let chatContext: string | null = null;
  function useChatContext(): string | null {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    return chatContext;
  }

  let motionReduced = false;
  function useReducedMotion(): boolean {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    return motionReduced;
  }

  let colorScheme: "light" | "dark" = "light";
  function useColorScheme(): "light" | "dark" {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    colorSchemeUsed = true;
    return colorScheme;
  }

  // ---- V2 declarative shared state (`useShared(name)`) ----------------------
  let v2Kinds: Record<string, string> = createNullObj();
  let v2States: Record<string, any> = createNullObj();
  let v2Locked: Record<string, true> = createNullObj();
  let v2Pending: Record<string, true> = createNullObj();
  let v2Writable: Record<string, true> = createNullObj();
  let v2Advanceable: Record<string, Record<string, true>> = createNullObj();
  let v2LastErrors: Record<string, string> = createNullObj();
  let v2Conflicts: Record<string, any> = createNullObj();
  let v2RawJson = "";

  function applySharedV2Payload(json: string): boolean {
    if (json === v2RawJson) return false;
    const parsed = jsonParse(json) as V2SharedPayload;
    if (!parsed || typeof parsed !== "object") return false;
    v2RawJson = json;

    const nextKinds = createNullObj();
    if (parsed.kinds && typeof parsed.kinds === "object") {
      const ks = ownKeys(parsed.kinds);
      for (let i = 0; i < ks.length; i++) nextKinds[ks[i]!] = parsed.kinds[ks[i]!]!;
    }
    v2Kinds = nextKinds;

    const nextStates = createNullObj();
    if (parsed.snapshot && parsed.snapshot.states && typeof parsed.snapshot.states === "object") {
      const sks = ownKeys(parsed.snapshot.states);
      for (let i = 0; i < sks.length; i++) nextStates[sks[i]!] = parsed.snapshot.states[sks[i]!];
    }
    v2States = nextStates;

    const nextLocked = createNullObj();
    const lockedArr = parsed.snapshot && isArray(parsed.snapshot.lockedStates) ? parsed.snapshot.lockedStates : [];
    for (let i = 0; i < lockedArr.length; i++) nextLocked[lockedArr[i]!] = true;
    v2Locked = nextLocked;

    const nextPending = createNullObj();
    const pendArr = isArray(parsed.pendingStates) ? parsed.pendingStates : [];
    for (let i = 0; i < pendArr.length; i++) nextPending[pendArr[i]!] = true;
    v2Pending = nextPending;

    const nextWritable = createNullObj();
    const writArr = isArray(parsed.writableStates) ? parsed.writableStates : [];
    for (let i = 0; i < writArr.length; i++) nextWritable[writArr[i]!] = true;
    v2Writable = nextWritable;

    const nextAdv = createNullObj();
    if (parsed.advanceableTargets && typeof parsed.advanceableTargets === "object") {
      const aks = ownKeys(parsed.advanceableTargets);
      for (let i = 0; i < aks.length; i++) {
        const k = aks[i]!;
        const targetMap = createNullObj();
        const targets = parsed.advanceableTargets[k];
        if (isArray(targets)) {
          for (let j = 0; j < targets.length; j++) targetMap[targets[j]!] = true;
        }
        nextAdv[k] = targetMap;
      }
    }
    v2Advanceable = nextAdv;

    const nextErrors = createNullObj();
    if (parsed.lastErrors && typeof parsed.lastErrors === "object") {
      const eks = ownKeys(parsed.lastErrors);
      for (let i = 0; i < eks.length; i++) nextErrors[eks[i]!] = parsed.lastErrors[eks[i]!]!;
    }
    v2LastErrors = nextErrors;

    const nextConflicts = createNullObj();
    if (parsed.conflicts && typeof parsed.conflicts === "object") {
      const cks = ownKeys(parsed.conflicts);
      for (let i = 0; i < cks.length; i++) nextConflicts[cks[i]!] = parsed.conflicts[cks[i]!];
    }
    v2Conflicts = nextConflicts;

    return true;
  }

  // Deep-clone via safeJsonStringify (never calls user `.toJSON()`, never returns live internal refs!).
  function cloneSafe(val: any): any {
    if (val === null || val === undefined || typeof val !== "object") return val;
    try {
      return jsonParse(safeJsonStringify(val));
    } catch {
      return isArray(val) ? [] : {};
    }
  }

  function emitSharedOp(
    stateName: string,
    opObj: Record<string, any>,
    ifSeq?: number | null,
    debounceMs?: number,
  ): boolean {
    if (origin !== "event") {
      denied("useShared." + stateName + "." + StringC(opObj.type), stateName);
      return false;
    }
    if (typeof hostSharedOp !== "function") return false;
    const safeOp = createNullObj();
    const opKeys = ownKeys(opObj);
    for (let i = 0; i < opKeys.length; i++) {
      const k = opKeys[i]!;
      safeOp[k] = opObj[k];
    }
    const envelope = createNullObj();
    envelope.state = stateName;
    envelope.op = safeOp;
    if (activeSourceNodeId !== null) envelope.sourceNodeId = activeSourceNodeId;
    if (ifSeq !== undefined) envelope.ifSeq = ifSeq;
    if (typeof debounceMs === "number" && isFiniteNum(debounceMs) && debounceMs > 0) {
      envelope.debounceMs = debounceMs > 5000 ? 5000 : Math.floor(debounceMs);
    }
    const serialized = safeJsonStringify(envelope);
    if (typeof serialized !== "string") {
      throw new ErrorC('useShared("' + stateName + '"): operation arguments must be JSON-serializable');
    }
    if (serialized.length > SHARED_MAX) {
      throw new ErrorC('useShared("' + stateName + '"): operation payload exceeds ' + SHARED_MAX + " characters");
    }
    const updatedJson = hostSharedOp(serialized);
    if (typeof updatedJson === "string" && updatedJson.length > 0) {
      applySharedV2Payload(updatedJson);
      dirty = true;
    }
    return true;
  }

  function useShared(name: string): Record<string, any> {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    if (typeof name !== "string" || !hasOwn(v2Kinds, name)) {
      const declared = ownKeys(v2Kinds);
      const avail = declared.length > 0 ? " Declared: " + arrJoin(declared, ", ") + "." : "";
      throw new ErrorC(
        'Unknown shared state "' +
          StringC(name) +
          '".' +
          avail +
          ' Declare it in `export const shared = { ... }` at the top of the file.',
      );
    }
    const kind = v2Kinds[name]!;
    const st = hasOwn(v2States, name) ? v2States[name] : null;
    const locked = hasOwn(v2Locked, name);
    const pending = hasOwn(v2Pending, name);
    const canWrite = hasOwn(v2Writable, name) && !locked;
    const lastError = hasOwn(v2LastErrors, name) ? v2LastErrors[name] : null;
    const conflict = hasOwn(v2Conflicts, name) ? cloneSafe(v2Conflicts[name]) : null;
    const seq = st && typeof st.seq === "number" ? st.seq : 0;
    const redacted = Boolean(st && st.redacted === true);

    if (kind === "field") {
      return freeze({
        kind: "field",
        value: st ? cloneSafe(st.value) : null,
        seq,
        updatedBy: st ? st.updatedBy ?? null : null,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        set: (value: any, ifSeqOrOpts?: number | null | { ifSeq?: number | null; debounceMs?: number }) => {
          if (ifSeqOrOpts && typeof ifSeqOrOpts === "object") {
            const seqArg = hasOwn(ifSeqOrOpts, "ifSeq") ? ifSeqOrOpts.ifSeq : undefined;
            const debArg = hasOwn(ifSeqOrOpts, "debounceMs") ? ifSeqOrOpts.debounceMs : undefined;
            return emitSharedOp(name, { type: "set", value }, seqArg, debArg);
          }
          return emitSharedOp(name, { type: "set", value }, ifSeqOrOpts);
        },
      });
    }

    if (kind === "perUser") {
      const mine = st ? cloneSafe(st.mine ?? null) : null;
      const counts = st && st.counts ? freeze(cloneSafe(st.counts)) : undefined;
      const total = st && typeof st.total === "number" ? st.total : 0;
      const entries = st && isArray(st.entries) ? freeze(cloneSafe(st.entries)) : undefined;
      const valueObj: Record<string, any> = { mine, total };
      if (counts !== undefined) valueObj.counts = counts;
      if (entries !== undefined) valueObj.entries = entries;
      return freeze({
        kind: "perUser",
        value: freeze(valueObj),
        mine,
        counts,
        total,
        entries,
        seq,
        redacted: false,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        set: (value: any) => emitSharedOp(name, { type: "set", value }),
        clear: () => emitSharedOp(name, { type: "clear" }),
      });
    }

    if (kind === "set") {
      const items = st && isArray(st.items) ? freeze(cloneSafe(st.items)) : freeze([]);
      return freeze({
        kind: "set",
        value: items,
        items,
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        has: (v: any): boolean => {
          for (let i = 0; i < items.length; i++) {
            if (objectIs(items[i], v)) return true;
          }
          return false;
        },
        add: (value: any) => emitSharedOp(name, { type: "add", value }),
        remove: (value: any) => emitSharedOp(name, { type: "remove", value }),
      });
    }

    if (kind === "list") {
      const items = st && isArray(st.items) ? freeze(cloneSafe(st.items)) : freeze([]);
      return freeze({
        kind: "list",
        value: items,
        items,
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        append: (item: any, appendOpts?: { afterId?: string | null; beforeId?: string | null }) => {
          const op: Record<string, any> = { type: "append", item };
          if (appendOpts && typeof appendOpts === "object") {
            if (hasOwn(appendOpts, "afterId") && appendOpts.afterId !== undefined) op.afterId = appendOpts.afterId;
            if (hasOwn(appendOpts, "beforeId") && appendOpts.beforeId !== undefined) op.beforeId = appendOpts.beforeId;
          }
          return emitSharedOp(name, op);
        },
        update: (id: string, item: any, ifSeq?: number | null) => {
          let nextItem = item;
          if (item && typeof item === "object" && !isArray(item) && typeof id === "string") {
            let existingVal: any = null;
            for (let i = 0; i < items.length; i++) {
              const entry = items[i];
              if (entry && entry.id === id) {
                existingVal = entry.value;
                break;
              }
            }
            if (existingVal && typeof existingVal === "object" && !isArray(existingVal)) {
              const merged = createNullObj();
              const prevKeys = ownKeys(existingVal);
              for (let i = 0; i < prevKeys.length; i++) {
                const k = prevKeys[i]!;
                merged[k] = existingVal[k];
              }
              const patchKeys = ownKeys(item);
              for (let i = 0; i < patchKeys.length; i++) {
                const k = patchKeys[i]!;
                if (item[k] !== undefined) merged[k] = item[k];
              }
              nextItem = merged;
            }
          }
          return emitSharedOp(name, { type: "update", id, item: nextItem }, ifSeq);
        },
        remove: (id: string) => emitSharedOp(name, { type: "remove", id }),
        move: (id: string, moveOpts?: { afterId?: string | null; beforeId?: string | null }) => {
          const op: Record<string, any> = { type: "move", id };
          if (moveOpts && typeof moveOpts === "object") {
            if (hasOwn(moveOpts, "afterId") && moveOpts.afterId !== undefined) op.afterId = moveOpts.afterId;
            if (hasOwn(moveOpts, "beforeId") && moveOpts.beforeId !== undefined) op.beforeId = moveOpts.beforeId;
          }
          return emitSharedOp(name, op);
        },
      });
    }

    if (kind === "counter") {
      return freeze({
        kind: "counter",
        value: st && typeof st.value === "number" ? st.value : 0,
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        add: (delta: number) => emitSharedOp(name, { type: "add", delta }),
        increment: (delta?: number) => emitSharedOp(name, { type: "add", delta: typeof delta === "number" ? delta : 1 }),
      });
    }

    // stage
    const current = st && typeof st.current === "string" ? st.current : "";
    const advMap = hasOwn(v2Advanceable, name) ? v2Advanceable[name]! : createNullObj();
    return freeze({
      kind: "stage",
      value: current,
      current,
      seq,
      updatedBy: st ? st.updatedBy ?? null : null,
      redacted: false,
      pending,
      locked,
      canWrite,
      lastError,
      conflict,
      canAdvanceTo: (target: string): boolean => typeof target === "string" && hasOwn(advMap, target),
      advance: (to: string) => emitSharedOp(name, { type: "advance", to }),
    });
  }

  // ---- Event allowlist & origin tiering (closes P0-5) -----------------------
  const PRIVILEGED_USER_EVENTS: Record<string, true> = createNullObj();
  const privList = [
    "click", "doubleClick", "submit", "change", "input",
    "keyDown", "keyUp", "keyPress",
    "select", "pointerDown", "pointerUp", "mouseDown", "mouseUp",
    // Real React UI library controlled callbacks (@botiverse/raft-ui, @pika-lab/react, Base UI, Radix):
    "valueChange", "checkedChange", "pressedChange", "openChange", "selectedChange",
    "tabChange", "activeChange", "sortChange", "pageChange", "filterChange",
    "dateChange", "colorChange", "rangeChange", "stepChange",
    "updateValue", "updateChecked", "updateOpen", "updateShow", "updateExpandedNames", "updatePage",
    "commit", "cancel", "confirm", "dismiss", "action", "close", "clear", "search", "copy", "remove", "reorder",
  ];
  for (let i = 0; i < privList.length; i++) PRIVILEGED_USER_EVENTS[privList[i]!] = true;

  const PASSIVE_UI_EVENTS: Record<string, true> = createNullObj();
  const passiveList = [
    "focus", "blur", "mouseEnter", "mouseLeave", "mouseMove",
    "pointerEnter", "pointerLeave", "pointerMove", "pointerCancel",
    "scroll", "wheel",
  ];
  for (let i = 0; i < passiveList.length; i++) PASSIVE_UI_EVENTS[passiveList[i]!] = true;

  function isAllowedEventName(name: string): boolean {
    return hasOwn(PRIVILEGED_USER_EVENTS, name) || hasOwn(PASSIVE_UI_EVENTS, name);
  }

  // ---- render -> plain JSON VNode tree --------------------------------------
  const SAFE_SLOT_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
  const SAFE_KEY_SEG_RE = /^[A-Za-z0-9_-]{1,24}$/;

  function eventName(k: string): string | null {
    if (k.length < 3) return null;
    const c = strCode(k, 2);
    if (strCode(k, 0) === 111 && strCode(k, 1) === 110 && c >= 65 && c <= 90) {
      return strLower(strSlice(k, 2, 3)) + strSlice(k, 3);
    }
    return null;
  }

  function isElementOrElementArray(val: any, depth: number): boolean {
    if (val === null || val === undefined || typeof val !== "object" || depth > 4) return false;
    if (hasOwn(val, "$el") && val.$el === true) return true;
    if (isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (isElementOrElementArray(val[i], depth + 1)) return true;
      }
    }
    return false;
  }

  function cloneBoundedJsonValue(val: any, depth: number, budget: { count: number }): any {
    if (depth > MAX_JSON_PROP_DEPTH) return undefined;
    if (++budget.count > MAX_JSON_PROP_NODES) return undefined;
    if (val === null) return null;
    const t = typeof val;
    if (t === "string") return val.length <= 4096 ? val : undefined;
    if (t === "boolean") return val;
    if (t === "number") return isFiniteNum(val) ? val : undefined;
    if (t !== "object") return undefined;
    if (hasOwn(val, "$el") && val.$el === true) return undefined;
    if (hasOwn(val, "$evt") && val.$evt === true) return StringC(val);
    if (isArray(val)) {
      if (val.length > 256) return undefined;
      const out: any[] = [];
      for (let i = 0; i < val.length; i++) {
        const item = cloneBoundedJsonValue(val[i], depth + 1, budget);
        if (item === undefined) return undefined;
        arrPush(out, item);
      }
      return out;
    }
    const proto = getProtoOf(val);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const ks = ownKeys(val);
    if (ks.length > 256) return undefined;
    const out = createNullObj();
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      if (k === "__proto__" || k === "constructor" || k === "prototype" || k.length > 128) continue;
      const v = val[k];
      if (v === undefined) continue;
      const cv = cloneBoundedJsonValue(v, depth + 1, budget);
      if (cv === undefined) return undefined;
      out[k] = cv;
    }
    return out;
  }

  function makeV2NodeId(path: string): string {
    let base = path.length <= 63 ? path : "nh_" + fnvHex(path);
    if (!hasOwn(usedV2NodeIds, base)) {
      usedV2NodeIds[base] = true;
      return base;
    }
    let suffix = 1;
    while (true) {
      const tail = "_" + StringC(suffix);
      const cand = strSlice(base, 0, 64 - tail.length) + tail;
      if (!hasOwn(usedV2NodeIds, cand)) {
        usedV2NodeIds[cand] = true;
        return cand;
      }
      suffix++;
    }
  }

  function makeV2HandlerId(nodeId: string, evName: string): string {
    const direct = nodeId + ":" + evName;
    let base = direct.length <= 64 ? direct : "ev_" + fnvHex(direct);
    if (!hasOwn(v2Building, base)) return base;
    let suffix = 1;
    while (true) {
      const tail = "_" + StringC(suffix);
      const cand = strSlice(base, 0, 64 - tail.length) + tail;
      if (!hasOwn(v2Building, cand)) return cand;
      suffix++;
    }
  }

  function formatV2KeySegment(key: string): string {
    return reTest(SAFE_KEY_SEG_RE, key) ? "k_" + key : "kh_" + fnvHex(key);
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
    let p: Record<string, any> | null = null;
    let ev: Record<string, string> | null = null;
    let slots: Record<string, any[]> | null = null;
    const keys = ownKeys(props);

    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k === "key" || k === "children") continue;
      const v = props[k];
      if (v === undefined) continue;
      const t = typeof v;

      if (t === "function") {
        const name = eventName(k);
        if (name === null) {
          note("PROP_DROPPED", "<" + tag + '>: function prop "' + k + '" is not an event handler', nodeId);
          continue;
        }
        if (!isAllowedEventName(name)) {
          note("PROP_DROPPED", 'Dropped disallowed event "' + k + '" on <' + tag + ">", nodeId);
          continue;
        }
        if (v2HandlerCount >= MAX_HANDLERS) {
          if (!handlerLimitNoted) {
            handlerLimitNoted = true;
            note("TREE_LIMIT", "Event handler count exceeded limit (" + MAX_HANDLERS + ")", nodeId);
          }
          continue;
        }
        v2HandlerCount++;
        const handlerId = makeV2HandlerId(nodeId, name);
        v2Building[handlerId] = { fn: v, nodeId, evName: name };
        if (ev === null) ev = createNullObj();
        ev[name] = handlerId;
      } else if (isComponent && isElementOrElementArray(v, 0)) {
        if (!reTest(SAFE_SLOT_RE, k) || k === "__proto__" || k === "constructor" || k === "prototype") {
          note("PROP_DROPPED", "<" + tag + '>: invalid slot prop name "' + k + '"', nodeId);
          continue;
        }
        const slotOut: any[] = [];
        emit(v, nodeId + ":s_" + k, slotOut, depth + 1, false);
        if (slots === null) slots = createNullObj();
        slots[k] = slotOut;
      } else if (v && typeof v === "object" && hasOwn(v, "$evt") && v.$evt === true) {
        if (p === null) p = createNullObj();
        p[k] = StringC(v);
      } else if (t === "string" || t === "boolean" || v === null) {
        if (p === null) p = createNullObj();
        p[k] = v;
      } else if (t === "number") {
        if (isFiniteNum(v)) {
          if (p === null) p = createNullObj();
          p[k] = v;
        }
      } else if (isArray(v)) {
        const cleanArr: any[] = [];
        let ok = true;
        for (let j = 0; j < v.length; j++) {
          const item = v[j];
          const it = typeof item;
          if (it === "string" || it === "boolean" || item === null) {
            arrPush(cleanArr, item);
          } else if (it === "number" && isFiniteNum(item)) {
            arrPush(cleanArr, item);
          } else {
            ok = false;
            break;
          }
        }
        if (ok) {
          if (p === null) p = createNullObj();
          p[k] = cleanArr;
        } else if (isComponent) {
          // Structured JSON array prop for registered rich components (`<Map markers={[...]} />`, `<DataTable />`)
          const jsonVal = cloneBoundedJsonValue(v, 0, { count: 0 });
          if (jsonVal !== undefined && safeJsonStringify(jsonVal).length <= MAX_JSON_PROP_CHARS) {
            if (p === null) p = createNullObj();
            p[k] = jsonVal;
          } else {
            note("PROP_DROPPED", "<" + tag + '>: array prop "' + k + '" exceeded JSON bounds or contained invalid items', nodeId);
          }
        } else {
          note("PROP_DROPPED", "<" + tag + '>: non-primitive array prop "' + k + '" dropped', nodeId);
        }
      } else if (k === "style" && v && t === "object" && !hasOwn(v, "$el") && !isArray(v)) {
        const sKeys = ownKeys(v);
        if (sKeys.length > 256) {
          note("PROP_DROPPED", "<" + tag + '>: style prop exceeded 256 keys and was dropped', nodeId);
          continue;
        }
        const cleanStyle = createNullObj();
        let keptStyle = 0;
        for (let si = 0; si < sKeys.length; si++) {
          const sk = sKeys[si]!;
          if (sk === "__proto__" || sk === "constructor" || sk === "prototype") continue;
          const sv = v[sk];
          if (typeof sv === "string") {
            cleanStyle[sk] = sv;
            keptStyle++;
          } else if (typeof sv === "number" && isFiniteNum(sv)) {
            cleanStyle[sk] = sv;
            keptStyle++;
          }
        }
        if (keptStyle > 0) {
          if (p === null) p = createNullObj();
          p.style = cleanStyle;
        }
      } else if (isComponent && v && t === "object" && !hasOwn(v, "$el")) {
        // Structured JSON object prop for registered rich components (`<ECharts option={{...}} />`, `<Map />`)
        const jsonVal = cloneBoundedJsonValue(v, 0, { count: 0 });
        if (jsonVal !== undefined && safeJsonStringify(jsonVal).length <= MAX_JSON_PROP_CHARS) {
          if (p === null) p = createNullObj();
          p[k] = jsonVal;
        } else {
          note("PROP_DROPPED", "<" + tag + '>: object prop "' + k + '" is not a valid V2 prop', nodeId);
        }
      } else {
        note("PROP_DROPPED", "<" + tag + '>: object prop "' + k + '" is not a valid V2 prop', nodeId);
      }
    }

    return { p, e: ev, s: slots };
  }

  function isCallableComponent(type: any): boolean {
    if (typeof type === "function") return true;
    if (type && typeof type === "object") {
      if (hasOwn(type, "$fwd") && type.$fwd === true) return true;
      if (hasOwn(type, "$memo") && type.$memo === true) return true;
    }
    return false;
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
      pushBoundedText(out, StringC(node));
      return;
    }
    if (depth > MAX_DEPTH) throw new ErrorC("UI tree is too deep");
    if (isArray(node)) {
      const used = createNullObj();
      for (let i = 0; i < node.length; i++) {
        const child = node[i];
        const hasKey = child != null && typeof child === "object" && hasOwn(child, "$el") && child.$el === true && child.key != null;
        let seg = hasKey ? formatV2KeySegment(child.key) : "n" + StringC(i);
        if (used[seg] === true) {
          note("DUPLICATE_KEY", 'Duplicate sibling key "' + strSlice(StringC(child && child.key), 0, 60) + '"');
          seg = "n" + StringC(i);
        }
        used[seg] = true;
        const childPath = path ? path + ":" + seg : seg;
        emit(child, childPath, out, depth + 1, true);
      }
      return;
    }
    if (typeof node === "object" && hasOwn(node, "$evt") && node.$evt === true) {
      pushBoundedText(out, StringC(node));
      return;
    }
    if (typeof node !== "object" || !hasOwn(node, "$el") || node.$el !== true) {
      throw new ErrorC("Objects are not valid as a UI child");
    }
    if (++nodeCount > MAX_NODES) throw new ErrorC("UI tree is too large");

    // Apply explicit `key` for single-child / slot roots not already keyed by an array loop.
    let effPath = path;
    if (!keyAppliedByParent && node.key != null) {
      const seg = formatV2KeySegment(node.key);
      effPath = effPath ? effPath + ":" + seg : seg;
    }

    const type = node.type;
    if (type === FRAGMENT) {
      emit(node.children, effPath, out, depth + 1, false);
      return;
    }

    if (type === ERROR_BOUNDARY) {
      const savedLen = out.length;
      const savedEffLen = pendingEffects.length;
      try {
        emit(node.children, effPath + ":eb", out, depth + 1, false);
      } catch (err: any) {
        out.length = savedLen;
        pendingEffects.length = savedEffLen;
        const fb = hasOwn(node.props, "fallback") ? node.props.fallback : null;
        const fbNode = typeof fb === "function" ? fb(err) : fb;
        if (fbNode != null) {
          emit(fbNode, effPath + ":eb_fb", out, depth + 1, false);
        }
      }
      return;
    }

    // Context.Provider / Context.Consumer
    if (type && typeof type === "object" && hasOwn(type, "$ctxProvider") && type.$ctxProvider === true) {
      const ctxObj: ContextObj = type._ctx;
      const val = hasOwn(node.props, "value") ? node.props.value : ctxObj._defaultValue;
      arrPush(ctxObj._stack, val);
      try {
        emit(node.children, effPath, out, depth + 1, false);
      } finally {
        arrPop(ctxObj._stack);
      }
      return;
    }
    if (type && typeof type === "object" && hasOwn(type, "$ctxConsumer") && type.$ctxConsumer === true) {
      const ctxObj: ContextObj = type._ctx;
      const stack = ctxObj._stack;
      const val = stack.length > 0 ? stack[stack.length - 1] : ctxObj._defaultValue;
      const renderFn = node.children.length === 1 ? node.children[0] : null;
      if (typeof renderFn === "function") {
        emit(renderFn(val), effPath + ":c", out, depth + 1, false);
      }
      return;
    }

    if (isCallableComponent(type)) {
      let actualType = type;
      let memoCompare: ((prev: any, next: any) => boolean) | null = null;
      let isForwardRef = false;
      if (typeof actualType === "object" && hasOwn(actualType, "$memo") && actualType.$memo === true) {
        memoCompare = actualType.compare;
        actualType = actualType.type;
      }
      if (typeof actualType === "object" && hasOwn(actualType, "$fwd") && actualType.$fwd === true) {
        isForwardRef = true;
        actualType = actualType.render;
      }
      if (typeof actualType !== "function") {
        throw new ErrorC("Invalid component type");
      }

      const name = actualType.displayName || actualType.name || "";
      let inst = mapGet(instances, effPath);
      const sameType =
        inst !== undefined &&
        (inst.ver === codeVersion
          ? inst.type === type
          : name.length > 0 && inst.name === name);
      if (!sameType) {
        if (inst) unmount(inst);
        inst = { type, name, ver: codeVersion, hooks: [], gen, unmounted: false };
        mapSet(instances, effPath, inst);
      } else {
        inst!.type = type;
        inst!.ver = codeVersion;
      }
      inst!.gen = gen;

      const props: Record<string, any> = {};
      const pks = ownKeys(node.props);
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

      const prevCur = cur;
      const prevIdx = hookIdx;
      const prevRendering = isRenderingComponent;
      const savedEffStart = pendingEffects.length;
      cur = inst!;
      isRenderingComponent = true;
      let renderPasses = 0;
      try {
        do {
          renderPhaseUpdate = false;
          hookIdx = 0;
          pendingEffects.length = savedEffStart;
          res = isForwardRef ? actualType(props, forwardedRef) : actualType(props);
          if (++renderPasses > MAX_RENDER_PASSES) {
            throw new ErrorC("Too many re-renders. React limits the number of renders to prevent an infinite loop.");
          }
        } while (renderPhaseUpdate);
        // Clean up & truncate any trailing hooks if a component conditionally shrank hook count.
        if (inst!.hooks.length > hookIdx) {
          for (let hi = hookIdx; hi < inst!.hooks.length; hi++) {
            if (inst!.hooks[hi]!.kind === "effect") {
              try {
                runCleanup(inst!.hooks[hi]!);
              } catch {
                // Ignore cleanup error during hook truncation.
              }
            }
          }
          inst!.hooks.length = hookIdx;
        }
      } finally {
        cur = prevCur;
        hookIdx = prevIdx;
        isRenderingComponent = prevRendering;
      }

      if (memoCompare) {
        inst!.memoProps = props;
        inst!.memoResult = res;
      }

      // Bottom-up React effect order: save parent's newly queued effects, emit children first,
      // then append parent's effects after all child effects!
      const parentEffects = arrSlice(pendingEffects, savedEffStart);
      pendingEffects.length = savedEffStart;
      const nextPath = effPath ? effPath + ":r" : "r";
      emit(res, nextPath, out, depth + 1, false);
      for (let ei = 0; ei < parentEffects.length; ei++) {
        arrPush(pendingEffects, parentEffects[ei]!);
      }
      return;
    }

    const isComponent = typeof type !== "string";
    const tag = isComponent
      ? type && typeof type === "object" && hasOwn(type, "$host") && typeof type.$host === "string"
        ? type.$host
        : "?"
      : type;
    const nodeId = makeV2NodeId(effPath || "n0");

    // Host-tag swap reconciliation: changing `<div><Child/></div>` to `<span><Child/></span>`
    // unmounts child component instances under `nodeId` so hooks never leak across host tags.
    const prevTag = mapGet(prevHostTags, nodeId);
    if (prevTag !== undefined && prevTag !== tag) {
      unmountSubtree(nodeId);
    }
    mapSet(nextHostTags, nodeId, tag);

    const c: any[] = [];
    emit(node.children, nodeId, c, depth + 1, false);
    const ser = serializeV2Props(node.props, tag, nodeId, isComponent, depth);
    const el = createNullObj();
    el.id = nodeId;
    el.tag = tag;
    if (ser.p !== null) el.props = ser.p;
    if (ser.s !== null) el.slots = ser.s;
    if (ser.e !== null) el.events = ser.e;
    if (c.length > 0) el.children = c;
    arrPush(out, el);
  }

  function renderTree(): Record<string, any> {
    if (!root) throw new ErrorC("Nothing loaded");
    let out: any[] = [];
    let loops = 0;
    const prevInstancesGen = gen;
    try {
      do {
        dirty = false;
        cur = null;
        hookIdx = 0;
        gen++;
        v2Building = createNullObj();
        v2HandlerCount = 0;
        handlerLimitNoted = false;
        usedV2NodeIds = createNullObj();
        nextHostTags = new MapC<string, string>();
        pendingEffects = [];
        nodeCount = 0;
        frameTextChars = 0;
        textLimitNoted = false;
        notes = [];
        semanticValues = createNullObj();
        semanticCount = 0;
        colorSchemeUsed = false;
        out = [];
        origin = "render";
        emit([h(root, null)], "", out, 0, false);
        origin = "none";
        sweep();
        mapClear(prevHostTags);
        mapForEach(nextHostTags, (tagVal, p) => mapSet(prevHostTags, p, tagVal));
        flushEffects();
      } while (dirty && ++loops < 10);
      if (dirty && loops >= 10) {
        throw new ErrorC("Too many re-renders triggered by effects.");
      }
    } catch (e) {
      cur = null;
      isRenderingComponent = false;
      renderPhaseUpdate = false;
      root = goodRoot;
      origin = "none";
      v2Building = createNullObj();
      v2HandlerCount = 0;
      usedV2NodeIds = createNullObj();
      pendingEffects = [];
      // Remove any newly allocated instances from the failed render generation so closures never leak.
      const failedNew: string[] = [];
      mapForEach(instances, (inst, path) => {
        if (inst.gen > prevInstancesGen && inst.hooks.length === 0) arrPush(failedNew, path);
      });
      for (let i = 0; i < failedNew.length; i++) mapDelete(instances, failedNew[i]!);
      throw e;
    }
    goodRoot = root;
    v2Handlers = v2Building;
    let hasTouchedLocalState = false;
    mapForEach(instances, (inst) => {
      if (hasTouchedLocalState) return;
      for (let i = 0; i < inst.hooks.length; i++) {
        if (inst.hooks[i]!.kind === "state" && inst.hooks[i]!.touched === true) {
          hasTouchedLocalState = true;
          return;
        }
      }
    });
    const frame = createNullObj();
    frame.revision = ++frameSeq;
    frame.root = out;
    frame.usesColorScheme = colorSchemeUsed;
    frame.hasTouchedLocalState = hasTouchedLocalState;
    if (notes.length > 0) frame.diagnostics = notes;
    if (semanticCount > 0) frame.semanticValues = semanticValues;
    return frame;
  }

  // ---- host-ticked timers (separate rAF queue so reducedMotion never evicts timers)
  const MIN_DELAY = 4;
  const MAX_DELAY = 2_147_483_647;
  const MAX_TIMERS = 64;
  const MAX_RAF = 32;
  const timers = new MapC<number, TimerRecord>();
  const rafTimers = new MapC<number, RafRecord>();
  let nextTimerId = 1;
  let loading = 0;
  let runningTimer = 0;

  function addTimer(fn: any, delay: any, every: boolean, extraArgs: any[]): number {
    if (typeof fn !== "function") return 0;
    let ms = NumberC(delay);
    if (!isFiniteNum(ms) || ms < MIN_DELAY) ms = MIN_DELAY;
    else if (ms > MAX_DELAY) ms = MAX_DELAY;
    const id = nextTimerId++;
    mapSet(timers, id, {
      fn,
      at: hostNow!() + ms,
      every: every ? ms : 0,
      load: loading,
      args: extraArgs,
    });
    while (mapSize(timers) > MAX_TIMERS) {
      const oldest = mapFirstKey(timers);
      if (oldest !== undefined) mapDelete(timers, oldest);
    }
    return id;
  }

  function addRaf(fn: any): number {
    if (typeof fn !== "function") return 0;
    const id = nextTimerId++;
    mapSet(rafTimers, id, { fn, load: loading });
    while (mapSize(rafTimers) > MAX_RAF) {
      const oldest = mapFirstKey(rafTimers);
      if (oldest !== undefined) mapDelete(rafTimers, oldest);
    }
    return id;
  }

  function clearTimer(id: number): void {
    mapDelete(timers, id);
    mapDelete(rafTimers, id);
  }

  function clearAllTimers(): void {
    mapClear(timers);
    mapClear(rafTimers);
    runningTimer = 0;
  }

  function setTimeoutGuest(fn: any, ms?: any): number {
    const extra: any[] = [];
    for (let i = 2; i < arguments.length; i++) arrPush(extra, arguments[i]);
    return addTimer(fn, ms, false, extra);
  }
  function setIntervalGuest(fn: any, ms?: any): number {
    const extra: any[] = [];
    for (let i = 2; i < arguments.length; i++) arrPush(extra, arguments[i]);
    return addTimer(fn, ms, true, extra);
  }
  function rafGuest(fn: any): number {
    return addRaf(fn);
  }
  const perfApi = freeze({ now: () => hostNow!() });

  function schedule(): { raf: boolean; nextAt: number | null; count: number } {
    let next: number | null = null;
    mapForEach(timers, (t) => {
      if (next === null || t.at < next) next = t.at;
    });
    const raf = !motionReduced && mapSize(rafTimers) > 0;
    const out = createNullObj() as { raf: boolean; nextAt: number | null; count: number };
    out.raf = raf;
    out.nextAt = next;
    out.count = mapSize(timers) + mapSize(rafTimers);
    return out;
  }

  // ---- Module registry (virtual React + host components + preloaded CDN/mirror)
  let importsEnabled = false;
  const moduleSources = new MapC<string, string>();
  const moduleCache = new MapC<string, any>();
  const virtualComponentModules = new MapC<string, Record<string, any>>();

  function normalizeModuleNamespace(modExports: any): any {
    if (modExports == null || (typeof modExports !== "object" && typeof modExports !== "function")) {
      return freeze({ __esModule: true, default: modExports });
    }
    if (hasOwn(modExports, "__esModule") && modExports.__esModule) {
      return modExports;
    }
    if (typeof modExports === "object" && hasOwn(modExports, "default")) {
      return modExports;
    }
    const ns = createNullObj();
    ns.__esModule = true;
    ns.default = modExports;
    const ks = ownKeys(modExports);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      if (k !== "default" && k !== "__esModule") ns[k] = modExports[k];
    }
    return freeze(ns);
  }

  function makeReactModule(): any {
    const ns = createNullObj();
    ns.__esModule = true;
    ns.default = reactNamespace;
    const ks = ownKeys(reactNamespace);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      ns[k] = reactNamespace[k];
    }
    return freeze(ns);
  }

  const jsxRuntimeModule = freeze({
    __esModule: true,
    jsx: jsxFactory,
    jsxs: jsxFactory,
    jsxDEV: jsxFactory,
    Fragment: FRAGMENT,
  });

  function requireGuest(spec: string): any {
    if (typeof spec !== "string" || spec.length === 0) {
      throw new ErrorC("Invalid module specifier");
    }
    if (!importsEnabled) {
      throw new ErrorC(
        'import is not supported in Sprout UI code (tried to import "' +
          spec +
          '"). React hooks and registered components are globals.',
      );
    }
    if (spec === "react") {
      let cached = mapGet(moduleCache, "react");
      if (!cached) {
        cached = makeReactModule();
        mapSet(moduleCache, "react", cached);
      }
      return cached;
    }
    if (spec === "react/jsx-runtime" || spec === "react/jsx-dev-runtime") {
      return jsxRuntimeModule;
    }
    if (spec === "@sprout/host") {
      const out = createNullObj();
      out.__esModule = true;
      const ks = ownKeys(registeredHostComponents);
      for (let i = 0; i < ks.length; i++) out[ks[i]!] = registeredHostComponents[ks[i]!];
      out.default = freeze(out);
      return out;
    }
    const vMod = mapGet(virtualComponentModules, spec);
    if (vMod) return vMod;

    const cached = mapGet(moduleCache, spec);
    if (cached !== undefined) return cached;

    const src = mapGet(moduleSources, spec);
    if (src === undefined) {
      throw new ErrorC(
        'import is not supported in Sprout UI code (tried to import "' +
          spec +
          '"). React hooks and registered components are globals.',
      );
    }

    const modExports: Record<string, any> = {};
    const modObj = { exports: modExports };
    // Pre-cache to handle circular CJS requires cleanly.
    mapSet(moduleCache, spec, modExports);
    try {
      const loader = new FunctionC(
        "exports",
        "module",
        "require",
        '"use strict";\n' + src + "\n//# sourceURL=module:" + spec,
      );
      loader(modExports, modObj, requireGuest);
    } catch (err) {
      mapDelete(moduleCache, spec);
      throw err;
    }
    const resolved = normalizeModuleNamespace(modObj.exports);
    mapSet(moduleCache, spec, resolved);
    return resolved;
  }

  // ---- Lexical scanner for strict-mode `__load` (no `with (__scope)`) -------
  function isIdentStart(c: number): boolean {
    return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
  }
  function isIdentPart(c: number): boolean {
    return isIdentStart(c) || (c >= 48 && c <= 57);
  }
  function isUpper(c: number): boolean {
    return c >= 65 && c <= 90;
  }

  function scanModuleIdentifiers(code: string): {
    unboundTags: string[];
    topLevelCands: string[];
  } {
    const jsxTags: Record<string, true> = createNullObj();
    const declared: Record<string, true> = createNullObj();
    const topCands: string[] = [];
    const topCandsSeen: Record<string, true> = createNullObj();

    const len = code.length;
    let i = 0;
    let braceDepth = 0;
    let prevToken = "";
    let expectDeclName = false;
    let expectDeclIsTop = false;
    let parenAfterH = false;

    while (i < len) {
      const c = strCode(code, i);
      // Whitespace
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
        i++;
        continue;
      }
      // Line comment
      if (c === 47 && i + 1 < len && strCode(code, i + 1) === 47) {
        i += 2;
        while (i < len && strCode(code, i) !== 10 && strCode(code, i) !== 13) i++;
        continue;
      }
      // Block comment
      if (c === 47 && i + 1 < len && strCode(code, i + 1) === 42) {
        i += 2;
        while (i + 1 < len && !(strCode(code, i) === 42 && strCode(code, i + 1) === 47)) i++;
        i += 2;
        continue;
      }
      // String / template literals (skip contents so comments/strings never pollute scans!)
      if (c === 34 || c === 39 || c === 96) {
        const quote = c;
        i++;
        while (i < len) {
          const sc = strCode(code, i);
          if (sc === 92) {
            i += 2;
            continue;
          }
          if (sc === quote) {
            i++;
            break;
          }
          i++;
        }
        prevToken = "";
        expectDeclName = false;
        parenAfterH = false;
        continue;
      }
      if (c === 123) {
        braceDepth++;
        // Handle destructuring `const { A, B } = ...` by scanning simple names inside shallow destructure?
        // Conservatively reset expectDeclName on `{` unless we record destructured names below.
        if (expectDeclName) {
          i++;
          let dDepth = 1;
          while (i < len && dDepth > 0) {
            const dc = strCode(code, i);
            if (dc === 123) dDepth++;
            else if (dc === 125) {
              dDepth--;
              if (dDepth === 0) {
                i++;
                break;
              }
            } else if (isIdentStart(dc)) {
              const ds = i;
              i++;
              while (i < len && isIdentPart(strCode(code, i))) i++;
              const dName = strSlice(code, ds, i);
              // Record identifier after destructuring (might be key or binding; over-marking declared is safe for non-host tags).
              let peek = i;
              while (peek < len && (strCode(code, peek) === 32 || strCode(code, peek) === 9)) peek++;
              if (peek >= len || strCode(code, peek) !== 58) {
                declared[dName] = true;
              }
              continue;
            }
            i++;
          }
          braceDepth--;
          expectDeclName = false;
          prevToken = "}";
          continue;
        }
        prevToken = "{";
        parenAfterH = false;
        i++;
        continue;
      }
      if (c === 125) {
        if (braceDepth > 0) braceDepth--;
        prevToken = "}";
        expectDeclName = false;
        parenAfterH = false;
        i++;
        continue;
      }
      if (c === 40) {
        parenAfterH = prevToken === "__h" || prevToken === "h";
        prevToken = "(";
        expectDeclName = false;
        i++;
        continue;
      }
      if (isIdentStart(c)) {
        const start = i;
        i++;
        while (i < len && isIdentPart(strCode(code, i))) i++;
        const word = strSlice(code, start, i);

        if (parenAfterH && isUpper(strCode(word, 0))) {
          // Verify next non-space char is `,` or `)` (not `.` member access like `Icons.Home`)
          let peek = i;
          while (peek < len && (strCode(code, peek) === 32 || strCode(code, peek) === 9 || strCode(code, peek) === 10 || strCode(code, peek) === 13)) {
            peek++;
          }
          if (peek < len && (strCode(code, peek) === 44 || strCode(code, peek) === 41)) {
            jsxTags[word] = true;
          }
        }
        parenAfterH = false;

        if (expectDeclName) {
          declared[word] = true;
          if (expectDeclIsTop && isUpper(strCode(word, 0)) && !hasOwn(topCandsSeen, word)) {
            topCandsSeen[word] = true;
            arrPush(topCands, word);
          }
          expectDeclName = false;
          prevToken = word;
          continue;
        }

        if (
          (word === "function" || word === "class" || word === "const" || word === "let" || word === "var") &&
          prevToken !== "."
        ) {
          expectDeclName = true;
          expectDeclIsTop = braceDepth === 0;
        }
        prevToken = word;
        continue;
      }
      if (c === 46) {
        prevToken = ".";
        parenAfterH = false;
        i++;
        continue;
      }
      if (c === 42 && expectDeclName) {
        // `function* Gen()`
        i++;
        continue;
      }
      prevToken = "";
      expectDeclName = false;
      parenAfterH = false;
      i++;
    }

    const unboundTags: string[] = [];
    const tagKeys = ownKeys(jsxTags);
    for (let ti = 0; ti < tagKeys.length; ti++) {
      const tk = tagKeys[ti]!;
      if (
        tk === "exports" ||
        tk === "module" ||
        tk === "require" ||
        hasOwn(declared, tk) ||
        hasOwn(G, tk) ||
        hasOwn(RESERVED_GLOBALS, tk)
      ) {
        continue;
      }
      arrPush(unboundTags, tk);
    }
    return { unboundTags, topLevelCands: topCands };
  }

  // ---- host-only entry points -----------------------------------------------
  entry("__defineHosts", (json: string) => {
    const names = jsonParse(json) as string[];
    const upperRe = /^[A-Z][A-Za-z0-9_]*$/;
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      if (reTest(upperRe, n)) {
        const marker = freeze({ $host: n });
        registeredHostComponents[n] = marker;
        if (!hasOwn(RESERVED_GLOBALS, n)) {
          defineProp(G, n, {
            value: marker,
            writable: false,
            configurable: true,
            enumerable: true,
          });
        }
      }
    }
  });

  entry("__setImportsEnabled", (enabled: number) => {
    importsEnabled = enabled === 1;
  });

  entry("__registerModules", (json: string) => {
    importsEnabled = true;
    const map = jsonParse(json) as Record<string, string>;
    if (!map || typeof map !== "object") return;
    const ks = ownKeys(map);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      const src = map[k];
      if (typeof src === "string") {
        mapSet(moduleSources, k, src);
        mapDelete(moduleCache, k);
      }
    }
  });

  entry("__registerVirtualModules", (json: string) => {
    importsEnabled = true;
    const map = jsonParse(json) as Record<string, string[]>;
    if (!map || typeof map !== "object") return;
    const ks = ownKeys(map);
    for (let i = 0; i < ks.length; i++) {
      const spec = ks[i]!;
      const names = map[spec];
      if (!isArray(names)) continue;
      const ns = createNullObj();
      ns.__esModule = true;
      for (let j = 0; j < names.length; j++) {
        const compName = names[j]!;
        if (typeof compName === "string") {
          const marker = hasOwn(registeredHostComponents, compName)
            ? registeredHostComponents[compName]
            : freeze({ $host: compName });
          ns[compName] = marker;
        }
      }
      ns.default = freeze(ns);
      mapSet(virtualComponentModules, spec, ns);
      mapDelete(moduleCache, spec);
    }
  });

  entry("__setSharedV2", (json: string, shouldRender: number) => {
    if (!applySharedV2Payload(json)) return "";
    cur = null;
    dirty = false;
    return shouldRender !== 0 && root ? safeJsonStringify(renderTree()) : "";
  });

  entry("__setChatContext", (value: any) => {
    const next = typeof value === "string" ? strSlice(value, 0, CHAT_TEXT_MAX) : null;
    if (next === chatContext) return "";
    chatContext = next;
    cur = null;
    dirty = false;
    return root ? safeJsonStringify(renderTree()) : "";
  });

  entry("__setMotion", (reduce: number) => {
    const next = reduce === 1;
    if (next === motionReduced) return "";
    motionReduced = next;
    cur = null;
    dirty = false;
    return root ? safeJsonStringify(renderTree()) : "";
  });

  entry("__setColorScheme", (scheme: string) => {
    const next: "light" | "dark" = scheme === "dark" ? "dark" : "light";
    if (next === colorScheme) return "";
    colorScheme = next;
    if (!colorSchemeUsed || !root) return "";
    cur = null;
    dirty = false;
    return safeJsonStringify(renderTree());
  });

  entry("__schedule", () => safeJsonStringify(schedule()));
  entry("__render", () => safeJsonStringify(renderTree()));

  entry("__unmount", () => {
    clearAllTimers();
    const all: ComponentInstance[] = [];
    mapForEach(instances, (inst) => arrPush(all, inst));
    mapClear(instances);
    mapClear(prevHostTags);
    for (let i = 0; i < all.length; i++) unmount(all[i]!);
    v2Handlers = createNullObj();
    v2Building = createNullObj();
    semanticValues = createNullObj();
    semanticCount = 0;
    return "";
  });

  entry("__tick", (nowMs: number) => {
    if (runningTimer) {
      mapDelete(timers, runningTimer);
      runningTimer = 0;
    }
    cur = null;
    dirty = false;
    const due: number[] = [];
    mapForEach(timers, (t, id) => {
      if (t.at <= nowMs) arrPush(due, id);
    });
    const dueRafs: number[] = [];
    if (!motionReduced) {
      mapForEach(rafTimers, (_r, id) => arrPush(dueRafs, id));
    }

    let ranTimer = false;
    for (let i = 0; i < due.length; i++) {
      const id = due[i]!;
      const t = mapGet(timers, id);
      if (!t) continue;
      ranTimer = true;
      if (t.every) t.at = nowMs + t.every;
      else mapDelete(timers, id);
      runningTimer = t.every ? id : 0;
      origin = "timer";
      try {
        rApply(t.fn, undefined, t.args);
      } catch (e: any) {
        hostLog!("error", "timer callback: " + (e && e.message ? e.message : StringC(e)));
      }
      origin = "none";
      runningTimer = 0;
    }
    for (let i = 0; i < dueRafs.length; i++) {
      const id = dueRafs[i]!;
      const r = mapGet(rafTimers, id);
      if (!r) continue;
      ranTimer = true;
      mapDelete(rafTimers, id);
      origin = "timer";
      try {
        r.fn(nowMs);
      } catch (e: any) {
        hostLog!("error", "rAF callback: " + (e && e.message ? e.message : StringC(e)));
      }
      origin = "none";
    }
    const frame = dirty && root ? renderTree() : null;
    const s: Record<string, any> = schedule();
    s.frame = frame;
    s.ranTimer = ranTimer;
    return safeJsonStringify(s);
  });

  entry("__load", (code: string, requireDefault: number) => {
    const scanned = scanModuleIdentifiers(code);
    const checks: string[] = [];
    for (let i = 0; i < scanned.topLevelCands.length; i++) {
      const n = scanned.topLevelCands[i]!;
      arrPush(checks, "typeof " + n + " === 'function' ? " + n + " : undefined");
    }
    const tail = "\n;return [" + arrJoin(checks, ",") + "];";

    // NOTE: Neither `exports.shared`, `exports.wake`, nor `exports.fallbackTemplate`
    // is ever read here; static extraction is the sole truth.
    const exportsObj: Record<string, any> = {};
    const moduleObj = { exports: exportsObj };

    const paramNames: string[] = ["exports", "module", "require"];
    const callArgs: any[] = [exportsObj, moduleObj, requireGuest];
    for (let i = 0; i < scanned.unboundTags.length; i++) {
      const tk = scanned.unboundTags[i]!;
      arrPush(paramNames, tk);
      arrPush(callArgs, freeze({ $host: tk }));
    }
    // Line 1 of body is `"use strict";` -> `code` starts on line 4 of QuickJS stack (LOAD_LINES_BEFORE = 3).
    const body = '"use strict";\n' + code + tail;
    const fnArgs: string[] = [];
    for (let i = 0; i < paramNames.length; i++) arrPush(fnArgs, paramNames[i]!);
    arrPush(fnArgs, body);
    const fn = rConstruct(FunctionC, fnArgs) as (...args: any[]) => any;

    mapForEach(timers, (t, id) => {
      if (t.load) mapDelete(timers, id);
    });
    mapForEach(rafTimers, (r, id) => {
      if (r.load) mapDelete(rafTimers, id);
    });

    let cands: any;
    loading = 1;
    origin = "module";
    try {
      cands = rApply(fn, undefined, callArgs);
    } finally {
      loading = 0;
      origin = "none";
    }

    let next: any =
      hasOwn(exportsObj, "default") && isCallableComponent(exportsObj.default)
        ? exportsObj.default
        : moduleObj.exports !== exportsObj && isCallableComponent(moduleObj.exports)
          ? moduleObj.exports
          : null;
    if (!next && requireDefault) throw new ErrorC("Waiting for default export");
    if (!next && isArray(cands)) {
      for (let i = cands.length - 1; !next && i >= 0; i--) {
        if (isCallableComponent(cands[i])) next = cands[i];
      }
    }
    if (!next) throw new ErrorC("No root component: export default a function component");

    const nextName =
      typeof next === "function"
        ? next.displayName || next.name || ""
        : (next.displayName as string) || "";
    // Clear orphaned effect/click timers when switching to a different root component.
    if (root !== null && (nextName === "" || rootName === "" || nextName !== rootName)) {
      clearAllTimers();
    }
    root = next;
    rootName = nextName;
    codeVersion++;
  });

  function noop(): void {}
  function makeEvent(d: Record<string, any>): Record<string, any> {
    const value = hasOwn(d, "value") && typeof d.value === "string" ? d.value : undefined;
    const checked = hasOwn(d, "checked") && typeof d.checked === "boolean" ? d.checked : undefined;
    const rectLeft = hasOwn(d, "rectLeft") && typeof d.rectLeft === "number" && isFiniteNum(d.rectLeft) ? d.rectLeft : 0;
    const rectTop = hasOwn(d, "rectTop") && typeof d.rectTop === "number" && isFiniteNum(d.rectTop) ? d.rectTop : 0;
    const rectWidth = hasOwn(d, "rectWidth") && typeof d.rectWidth === "number" && isFiniteNum(d.rectWidth) ? d.rectWidth : 0;
    const rectHeight = hasOwn(d, "rectHeight") && typeof d.rectHeight === "number" && isFiniteNum(d.rectHeight) ? d.rectHeight : 0;
    const getBoundingClientRect = () => ({
      left: rectLeft,
      top: rectTop,
      width: rectWidth,
      height: rectHeight,
      right: rectLeft + rectWidth,
      bottom: rectTop + rectHeight,
      x: rectLeft,
      y: rectTop,
    });
    const target = { value, checked, getBoundingClientRect };
    const e: Record<string, any> = {
      $evt: true,
      target,
      currentTarget: target,
      value,
      checked,
      preventDefault: noop,
      stopPropagation: noop,
      toString: () => (value === undefined ? StringC(checked) : value),
    };
    const dks = ownKeys(d);
    for (let i = 0; i < dks.length; i++) {
      const k = dks[i]!;
      if (!hasOwn(e, k)) {
        const v = d[k];
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") e[k] = v;
      }
    }
    return e;
  }

  entry("__dispatch", (id: string, argsJson: string, requireTrusted?: number) => {
    const entryRec = typeof id === "string" && hasOwn(v2Handlers, id) ? v2Handlers[id] : undefined;
    if (!entryRec || typeof entryRec.fn !== "function") return "";
    const fn = entryRec.fn;
    const sourceNodeId = entryRec.nodeId;
    const evName = entryRec.evName;

    cur = null;
    dirty = false;
    const args = jsonParse(argsJson) as any[];
    let explicitUntrusted = false;
    for (let i = 0; i < args.length; i++) {
      const rawArg = args[i];
      if (rawArg && typeof rawArg === "object" && hasOwn(rawArg, "$event") && rawArg.$event && typeof rawArg.$event === "object") {
        if (requireTrusted === 1 && hasOwn(rawArg.$event, "isTrusted") && rawArg.$event.isTrusted === false) {
          explicitUntrusted = true;
        }
        args[i] = makeEvent(rawArg.$event);
      }
    }

    const isPrivileged = hasOwn(PRIVILEGED_USER_EVENTS, evName) && !explicitUntrusted;
    origin = isPrivileged ? "event" : "ui_passive";
    activeSourceNodeId = sourceNodeId;
    try {
      rApply(fn, undefined, args);
    } finally {
      origin = "none";
      activeSourceNodeId = null;
      if (typeof hostEndEvent === "function") hostEndEvent();
    }
    return dirty ? safeJsonStringify(renderTree()) : "";
  });

  // ---- frozen host API ------------------------------------------------------
  const draftFn = (text: any): void => {
    if (origin !== "event") {
      denied("host.chat.draft", text);
      return;
    }
    if (typeof text !== "string") throw new ErrorC("host.chat.draft(text): text must be a string");
    if (text.length > CHAT_TEXT_MAX) {
      throw new ErrorC("host.chat.draft: text exceeds " + CHAT_TEXT_MAX + " characters");
    }
    if (typeof hostChatDraft === "function") hostChatDraft(text);
  };

  const openLinkFn = (url: any): void => {
    if (origin !== "event") {
      denied("host.openLink", url);
      return;
    }
    if (typeof url !== "string") throw new ErrorC("host.openLink(url): url must be a string");
    if (typeof hostOpenLink === "function") hostOpenLink(url);
  };

  const invokeFn = (action: any, params?: any): void => {
    if (origin !== "event") {
      denied("host.invoke", typeof action === "string" ? action : "action");
      return;
    }
    if (typeof action !== "string" || action.length === 0 || action.length > 128) {
      throw new ErrorC("host.invoke(action, params): action must be a non-empty string");
    }
    const serialized = params === undefined ? "{}" : safeJsonStringify(params);
    if (serialized.length > SHARED_MAX) {
      throw new ErrorC("host.invoke: params exceed " + SHARED_MAX + " characters");
    }
    if (typeof hostInvoke === "function") hostInvoke(action, serialized);
  };

  const hostChat = freeze({ draft: draftFn });
  const hostApi = freeze({
    chat: hostChat,
    openLink: openLinkFn,
    invoke: invokeFn,
  });
  defineProp(G, "host", {
    value: hostApi,
    writable: false,
    configurable: false,
    enumerable: true,
  });

  // ---- agent globals --------------------------------------------------------
  function fmt(args: IArguments): string {
    const parts: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (typeof a === "string") arrPush(parts, a);
      else {
        try {
          arrPush(parts, safeJsonStringify(a));
        } catch {
          arrPush(parts, StringC(a));
        }
      }
    }
    return strSlice(arrJoin(parts, " "), 0, 2000);
  }
  function logger(level: string): () => void {
    return function (this: unknown) {
      hostLog!(level, fmt(arguments));
    };
  }
  const consoleApi = freeze({
    log: logger("log"),
    info: logger("log"),
    warn: logger("warn"),
    error: logger("error"),
    debug: logger("log"),
  });

  const hooks: Record<string, any> = {
    useState,
    useChatContext,
    useReducer,
    useMemo,
    useCallback,
    useRef,
    useEffect,
    useLayoutEffect,
    useId,
    useContext,
    useTransition,
    useDeferredValue,
    useSyncExternalStore,
    useReducedMotion,
    useColorScheme,
    useShared,
    useSemanticValue,
  };

  const reactNamespace: Record<string, any> = {
    createElement: h,
    cloneElement,
    isValidElement,
    Fragment: FRAGMENT,
    StrictMode: FRAGMENT,
    ErrorBoundary: ERROR_BOUNDARY,
    Children,
    forwardRef,
    memo,
    createContext,
    jsx: jsxFactory,
    jsxs: jsxFactory,
  };
  const hookNames = ownKeys(hooks);
  for (let i = 0; i < hookNames.length; i++) {
    const hn = hookNames[i]!;
    reactNamespace[hn] = hooks[hn];
  }
  freeze(reactNamespace);

  const lockGlobal = (name: string, value: any) => {
    defineProp(G, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  };

  lockGlobal("setTimeout", setTimeoutGuest);
  lockGlobal("setInterval", setIntervalGuest);
  lockGlobal("requestAnimationFrame", rafGuest);
  lockGlobal("clearTimeout", clearTimer);
  lockGlobal("clearInterval", clearTimer);
  lockGlobal("cancelAnimationFrame", clearTimer);
  lockGlobal("performance", perfApi);
  lockGlobal("console", consoleApi);
  lockGlobal("h", h);
  lockGlobal("__h", h);
  lockGlobal("__F", FRAGMENT);
  lockGlobal("Fragment", FRAGMENT);
  lockGlobal("StrictMode", FRAGMENT);
  lockGlobal("ErrorBoundary", ERROR_BOUNDARY);
  lockGlobal("forwardRef", forwardRef);
  lockGlobal("memo", memo);
  lockGlobal("createContext", createContext);
  lockGlobal("cloneElement", cloneElement);
  lockGlobal("isValidElement", isValidElement);
  lockGlobal("Children", Children);
  lockGlobal("React", reactNamespace);
  for (let i = 0; i < hookNames.length; i++) {
    const hn = hookNames[i]!;
    lockGlobal(hn, hooks[hn]);
  }

  // ---- Lockdown inside QuickJS realm (P0-2, P0-3, P0-4) ---------------------
  if (doLockdown) {
    // 1. Guard native C array & string ops against sparse/oversized CPU & memory DoS
    const origArrJoin = Array.prototype.join;
    const origArrFlat = Array.prototype.flat;
    const origArrFill = Array.prototype.fill;
    const origArrSort = Array.prototype.sort;
    const origArrReverse = Array.prototype.reverse;
    const origArrSplice = Array.prototype.splice;
    const origArrConcat = Array.prototype.concat;

    const assertArrLen = (target: any, op: string) => {
      if (target != null) {
        const l = NumberC(target.length);
        if (l > MAX_NATIVE_ARRAY_OP_LEN) {
          throw new RangeErrorC("Array." + op + " length exceeded limit (" + MAX_NATIVE_ARRAY_OP_LEN + ")");
        }
      }
    };

    Array.prototype.join = function (this: any, _sep?: string) {
      assertArrLen(this, "join");
      return rApply(origArrJoin, this, arguments);
    };
    if (typeof origArrFlat === "function") {
      Array.prototype.flat = function (this: any) {
        assertArrLen(this, "flat");
        return rApply(origArrFlat, this, arguments);
      };
    }
    Array.prototype.fill = function (this: any) {
      assertArrLen(this, "fill");
      return rApply(origArrFill, this, arguments);
    };
    Array.prototype.sort = function (this: any) {
      assertArrLen(this, "sort");
      return rApply(origArrSort, this, arguments);
    };
    Array.prototype.reverse = function (this: any) {
      assertArrLen(this, "reverse");
      return rApply(origArrReverse, this, arguments);
    };
    Array.prototype.splice = function (this: any) {
      assertArrLen(this, "splice");
      return rApply(origArrSplice, this, arguments);
    };
    Array.prototype.concat = function (this: any) {
      let total = this != null ? NumberC(this.length) || 0 : 0;
      for (let i = 0; i < arguments.length; i++) {
        const a = arguments[i];
        total += isArray(a) ? a.length : 1;
        if (total > MAX_NATIVE_ARRAY_OP_LEN) {
          throw new RangeErrorC("Array.concat length exceeded limit (" + MAX_NATIVE_ARRAY_OP_LEN + ")");
        }
      }
      return rApply(origArrConcat, this, arguments);
    };

    const origStrRepeat = String.prototype.repeat;
    const origStrPadStart = String.prototype.padStart;
    const origStrPadEnd = String.prototype.padEnd;

    String.prototype.repeat = function (this: any, count: number) {
      const s = StringC(this);
      const n = NumberC(count);
      const outLen = s.length * (isFiniteNum(n) && n > 0 ? Math.floor(n) : 0);
      if (outLen > MAX_NATIVE_STRING_OP_LEN) {
        throw new RangeErrorC("String.repeat output length exceeded limit");
      }
      chargeAlloc(outLen);
      return rApply(origStrRepeat, this, arguments);
    };
    String.prototype.padStart = function (this: any, targetLen: number) {
      const n = NumberC(targetLen);
      if (n > MAX_NATIVE_STRING_OP_LEN) {
        throw new RangeErrorC("String.padStart output length exceeded limit");
      }
      if (isFiniteNum(n) && n > 0) chargeAlloc(n);
      return rApply(origStrPadStart, this, arguments);
    };
    String.prototype.padEnd = function (this: any, targetLen: number) {
      const n = NumberC(targetLen);
      if (n > MAX_NATIVE_STRING_OP_LEN) {
        throw new RangeErrorC("String.padEnd output length exceeded limit");
      }
      if (isFiniteNum(n) && n > 0) chargeAlloc(n);
      return rApply(origStrPadEnd, this, arguments);
    };

    // Guard %TypedArray%.prototype native ops & ArrayBuffer / TypedArray cumulative allocations
    const TypedArrayProto = getProtoOf(Uint8Array.prototype);
    if (TypedArrayProto && typeof TypedArrayProto.sort === "function") {
      const origTaSort = TypedArrayProto.sort;
      const origTaJoin = TypedArrayProto.join;
      const origTaFill = TypedArrayProto.fill;
      const origTaReverse = TypedArrayProto.reverse;
      TypedArrayProto.sort = function (this: any) {
        assertArrLen(this, "TypedArray.sort");
        return rApply(origTaSort, this, arguments);
      };
      TypedArrayProto.join = function (this: any) {
        assertArrLen(this, "TypedArray.join");
        return rApply(origTaJoin, this, arguments);
      };
      TypedArrayProto.fill = function (this: any) {
        assertArrLen(this, "TypedArray.fill");
        return rApply(origTaFill, this, arguments);
      };
      TypedArrayProto.reverse = function (this: any) {
        assertArrLen(this, "TypedArray.reverse");
        return rApply(origTaReverse, this, arguments);
      };
    }

    const OrigArrayBuffer = G.ArrayBuffer;
    if (typeof OrigArrayBuffer === "function") {
      const GuardedArrayBuffer = new Proxy(OrigArrayBuffer, {
        construct(target, args, newTarget) {
          const byteLen = NumberC(args[0]);
          if (isFiniteNum(byteLen) && byteLen > 0) chargeAlloc(byteLen);
          return rConstruct(target, args, newTarget);
        },
      });
      defineProp(G, "ArrayBuffer", { value: GuardedArrayBuffer, writable: false, configurable: false, enumerable: false });
    }

    const typedNames = [
      "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
      "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
    ];
    for (let i = 0; i < typedNames.length; i++) {
      const tn = typedNames[i]!;
      const OrigTA = G[tn];
      if (typeof OrigTA !== "function") continue;
      const bpe = OrigTA.BYTES_PER_ELEMENT || 1;
      const GuardedTA = new Proxy(OrigTA, {
        construct(target, args, newTarget) {
          const first = args[0];
          if (typeof first === "number") {
            chargeAlloc(first * bpe);
          } else if (first && typeof first === "object" && !(first instanceof OrigArrayBuffer) && typeof first.length === "number") {
            chargeAlloc(first.length * bpe);
          }
          return rConstruct(target, args, newTarget);
        },
      });
      defineProp(G, tn, { value: GuardedTA, writable: false, configurable: false, enumerable: false });
    }

    // 2. Lock down `eval` and `Function` constructors (prevent unbudgeted dynamic compilation)
    const blockedDynamicCode = function blockedDynamicCode(): never {
      throw new ErrorC("Dynamic code evaluation (eval / Function) is disabled in Sprout sandbox");
    };
    freeze(blockedDynamicCode);
    try {
      defineProp(G, "eval", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
      defineProp(G, "Function", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
      defineProp(FunctionC.prototype, "constructor", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
      const asyncProto = getProtoOf(async function () {});
      if (asyncProto && asyncProto !== FunctionC.prototype) {
        defineProp(asyncProto, "constructor", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
      }
      const genProto = getProtoOf(function* () {});
      if (genProto && genProto !== FunctionC.prototype) {
        defineProp(genProto, "constructor", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
      }
    } catch {
      // Ignore if environment already locked these properties.
    }

    // 3. SES-style override-mistake mitigation before deep-freezing built-in prototypes.
    // Freezing data properties like `Object.prototype.valueOf` or `Map.prototype.constructor`
    // causes strict-mode subclass/prototype assignments (`M.prototype.valueOf = ...`,
    // `InternMap.prototype.constructor = InternMap`) in standard npm packages (`dayjs`, `d3-scale`,
    // etc.) to throw `TypeError: read-only`. Converting safe prototype properties to non-configurable
    // accessors keeps built-in prototypes 100% immutable while allowing child objects to shadow them.
    // Note: `Function.prototype.constructor` is NEVER included here; it remains locked to `blockedDynamicCode`.
    const getOwnPropDesc = Object.getOwnPropertyDescriptor;
    const TypeErrorC = TypeError;
    const enablePrototypeOverrides = (proto: any, keys: readonly string[]) => {
      if (!proto || (typeof proto !== "object" && typeof proto !== "function")) return;
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!;
        let desc: PropertyDescriptor | undefined;
        try {
          desc = getOwnPropDesc(proto, key);
        } catch {
          continue;
        }
        if (!desc || !desc.configurable || !("value" in desc)) continue;
        const origValue = desc.value;
        const origEnumerable = !!desc.enumerable;
        try {
          defineProp(proto, key, {
            enumerable: origEnumerable,
            configurable: false,
            get() {
              return origValue;
            },
            set(nextVal: any) {
              if (this === proto) {
                throw new TypeErrorC(`Cannot assign to read only property '${key}' of built-in prototype`);
              }
              if (this == null || (typeof this !== "object" && typeof this !== "function")) {
                throw new TypeErrorC(`Cannot create property '${key}' on primitive`);
              }
              defineProp(this, key, {
                value: nextVal,
                writable: true,
                enumerable: true,
                configurable: true,
              });
            },
          });
        } catch {
          // Ignore non-redefinable exotic descriptors.
        }
      }
    };

    const COMMON_OVERRIDE_KEYS = ["constructor", "toString", "valueOf", "toLocaleString"];
    enablePrototypeOverrides(Object.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(FunctionC.prototype, ["toString"]);
    enablePrototypeOverrides(Array.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(String.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Number.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Boolean.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(RegExp.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Map.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Set.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(WeakMap.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(WeakSet.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Promise.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Date.prototype, COMMON_OVERRIDE_KEYS);
    enablePrototypeOverrides(Error.prototype, ["constructor", "toString", "valueOf"]);
    enablePrototypeOverrides(TypeError.prototype, ["constructor", "toString"]);
    enablePrototypeOverrides(RangeError.prototype, ["constructor", "toString"]);
    enablePrototypeOverrides(SyntaxError.prototype, ["constructor", "toString"]);
    enablePrototypeOverrides(ReferenceError.prototype, ["constructor", "toString"]);
    enablePrototypeOverrides(URIError.prototype, ["constructor", "toString"]);
    enablePrototypeOverrides(EvalError.prototype, ["constructor", "toString"]);

    // 4. Deep-freeze built-in prototypes & intrinsic namespaces (SES-style lockdown)
    const toFreeze: any[] = [
      Object, Object.prototype,
      FunctionC, FunctionC.prototype,
      Array, Array.prototype,
      String, String.prototype,
      Number, Number.prototype,
      Boolean, Boolean.prototype,
      Symbol, Symbol.prototype,
      RegExp, RegExp.prototype,
      Map, Map.prototype,
      Set, Set.prototype,
      WeakMap, WeakMap.prototype,
      WeakSet, WeakSet.prototype,
      Promise, Promise.prototype,
      JSON, Math, Date, Date.prototype,
      Error, Error.prototype,
      TypeError, TypeError.prototype,
      RangeError, RangeError.prototype,
      SyntaxError, SyntaxError.prototype,
      ReferenceError, ReferenceError.prototype,
      URIError, URIError.prototype,
      EvalError, EvalError.prototype,
      OrigArrayBuffer?.prototype,
      TypedArrayProto,
      DataView?.prototype,
      Reflect,
    ];
    for (let i = 0; i < toFreeze.length; i++) {
      const target = toFreeze[i];
      if (target != null && (typeof target === "object" || typeof target === "function")) {
        try {
          freeze(target);
        } catch {
          // Ignore non-freezable exotic intrinsics.
        }
      }
    }
  }
}
