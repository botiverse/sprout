/**
 * Hardened micro-React guest runtime executed inside QuickJS (compiled to ES2020 IIFE
 * by `scripts/build.mjs` and verified byte-for-byte against drift in unit tests).
 *
 * Security & correctness invariants:
 * - Captures primordials before any untrusted author code runs so prototype pollution
 *   (`Array.prototype.push`, `JSON.stringify`, `Map.prototype.*`, `Object.prototype.*`)
 *   cannot tamper with host communication, hook storage, or VNode emission.
 * - Host bridge bindings (`__log`, `__now`, `__enter`, `__denied`, `__sharedOp`, etc.)
 *   are pulled off `globalThis` and deleted immediately at startup.
 * - Host-only entry points (`__load`, `__render`, `__dispatch`, `__tick`, etc.) are
 *   guarded by host-armed `__enter` and installed as non-writable/non-configurable props.
 * - Strict origin check: ONLY real user event handlers (`origin === "event"`) may call
 *   `host.chat.draft`, `host.openLink`, `useShared(...).*`, or (V1 mode) `host.chat.send` / `useSharedState`.
 * - NEVER reads `exports.shared` / `exports.wake` / `exports.fallbackTemplate` / `exports.catalogVersion`
 *   from executed author code (header extraction via `@sprout/compiler/extract` is the sole truth).
 * - V2 mode emits `SAFE_ID_RE`-compliant deterministic node IDs, deterministic string event handler IDs,
 *   and recursive named `slots` for React element props (e.g. Popover/Tooltip/Dialog triggers & content).
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */

export interface GuestGlobal {
  __mode?: string;
  __log?: (level: string, message: string) => void;
  __now?: () => number;
  __enter?: (name: string) => number;
  __registerEntry?: (name: string, fn: (...args: any[]) => any) => void;
  __denied?: (what: string, origin: string, detail: string) => void;
  __chatDraft?: (text: string) => void;
  __chatSend?: (payloadJson: string) => void;
  __openLink?: (url: string) => void;
  __sharedWrite?: (stateJson: string) => void;
  __sharedOp?: (opJson: string) => string;
  [key: string]: any;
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
  name: string;
  hooks: HookSlot[];
  gen: number;
}

interface TimerRecord {
  fn: (ts?: number) => void;
  at: number;
  every: number;
  raf: boolean;
  load: number;
}

interface V2HandlerEntry {
  fn: (...args: any[]) => any;
  nodeId: string;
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

export function installGuestRuntime(G: GuestGlobal): void {
  // ---- capture primordials before any untrusted code executes ---------------
  const rApply = Reflect.apply;
  const defineProp = Object.defineProperty;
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
  const arrJoinFn = Array.prototype.join;
  const arrPush = <T>(arr: T[], item: T): void => {
    rApply(arrPushFn, arr, [item]);
  };
  const arrJoin = (arr: readonly string[], sep: string): string => rApply(arrJoinFn, arr, [sep]);

  const StringC = String;
  const NumberC = Number;
  const isFiniteNum = Number.isFinite;
  const ErrorC = Error;
  const FunctionC = Function;
  const ProxyC = Proxy;
  const MapC = Map;
  const mGet = MapC.prototype.get;
  const mSet = MapC.prototype.set;
  const mDelete = MapC.prototype.delete;
  const mForEach = MapC.prototype.forEach;
  const mSizeGetter = Object.getOwnPropertyDescriptor(MapC.prototype, "size")!.get!;
  const mapGet = <K, V>(m: Map<K, V>, k: K): V | undefined => rApply(mGet, m, [k]);
  const mapSet = <K, V>(m: Map<K, V>, k: K, v: V): void => {
    rApply(mSet, m, [k, v]);
  };
  const mapDelete = <K, V>(m: Map<K, V>, k: K): void => {
    rApply(mDelete, m, [k]);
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
  const sTrim = StringC.prototype.trim;
  const sIndexOf = StringC.prototype.indexOf;
  const sReplace = StringC.prototype.replace;
  const reExecFn = RegExp.prototype.exec;
  const reTestFn = RegExp.prototype.test;
  const reExec = (re: RegExp, s: string): RegExpExecArray | null => rApply(reExecFn, re, [s]);
  const reTest = (re: RegExp, s: string): boolean => rApply(reTestFn, re, [s]);

  const strSlice = (s: string, a: number, b?: number): string =>
    b === undefined ? rApply(sSlice, s, [a]) : rApply(sSlice, s, [a, b]);
  const strCode = (s: string, idx: number): number => rApply(sCharCodeAt, s, [idx]);
  const strLower = (s: string): string => rApply(sToLower, s, []);
  const strTrim = (s: string): string => rApply(sTrim, s, []);
  const strIndexOf = (s: string, sub: string): number => rApply(sIndexOf, s, [sub]);
  const strReplace = (s: string, re: RegExp, rep: string): string => rApply(sReplace, s, [re, rep]);

  // Safe JSON serializer that NEVER invokes `Object.prototype.toJSON`, `Array.prototype.toJSON`,
  // or user-defined `.toJSON()` hooks — allowing ordinary guest code to define `.toJSON()` freely
  // while keeping all guest -> host frames, schedules, and op envelopes unforgeable.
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

  const FRAGMENT = freeze({ $frag: true });

  // ---- pull & delete host bindings off globalThis immediately ---------------
  const mode = G.__mode === "v1" ? "v1" : "v2";
  delete G.__mode;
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
  const hostChatSend = G.__chatSend;
  delete G.__chatSend;
  const hostOpenLink = G.__openLink;
  delete G.__openLink;
  const hostSharedWrite = G.__sharedWrite;
  delete G.__sharedWrite;
  const hostSharedOp = G.__sharedOp;
  delete G.__sharedOp;

  if (typeof hostLog !== "function" || typeof hostNow !== "function" || typeof hostEnter !== "function") {
    throw new ErrorC("sprout guest runtime: __log, __now, and __enter are required");
  }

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
      // Register directly into host-owned QuickJSHandle map; never expose host entries on globalThis.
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

  // ---- micro-React state ----------------------------------------------------
  const instances = new MapC<string, ComponentInstance>();
  let v1Handlers: Array<(...args: any[]) => any> = [];
  let v1Building: Array<(...args: any[]) => any> = [];
  let v2Handlers: Record<string, V2HandlerEntry> = createNullObj();
  let v2Building: Record<string, V2HandlerEntry> = createNullObj();
  let usedV2NodeIds: Record<string, true> = createNullObj();
  let jsxNames: Record<string, boolean> = createNullObj();

  let root: ((props: Record<string, any>) => any) | null = null;
  let goodRoot: ((props: Record<string, any>) => any) | null = null;
  let cur: ComponentInstance | null = null;
  let hookIdx = 0;
  let dirty = false;
  let gen = 0;
  let pendingEffects: HookSlot[] = [];
  let nodeCount = 0;
  let codeVersion = 0;
  let frameSeq = 0;
  let notes: Array<{ code: string; message: string; nodeId?: string }> = [];
  let colorSchemeUsed = false;

  const MAX_NOTES = 16;
  const MAX_NODES = 12000;
  const MAX_DEPTH = 96;
  const MAX_TEXT_NODE_CHARS = 16384;
  const MAX_FRAME_TEXT_CHARS = 131072;
  const SHARED_MAX = 65536;
  const CHAT_TEXT_MAX = 4000;
  const CHAT_PAYLOAD_MAX = 16384;
  let frameTextChars = 0;
  let textLimitNoted = false;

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

  // ---- JSX factory ----------------------------------------------------------
  function h(type: any, props: Record<string, any> | null): VElementObj {
    const children: any[] = [];
    for (let i = 2; i < arguments.length; i++) {
      arrPush(children, arguments[i]);
    }
    const p = props || {};
    if (children.length === 0 && p.children !== undefined) {
      arrPush(children, p.children);
    }
    return {
      $el: true,
      type,
      props: p,
      key: p.key != null ? StringC(p.key) : null,
      children,
    };
  }

  // ---- standard React hooks -------------------------------------------------
  function slot(kind: string, make: () => Record<string, any>): HookSlot {
    if (!cur) throw new ErrorC("Hooks can only be called inside a component");
    const i = hookIdx++;
    let s = cur.hooks[i];
    if (!s || s.kind !== kind) {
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
      return jsonStringify(v);
    } catch {
      return "?";
    }
  }

  function useReducer<S, A>(
    reducer: (state: S, action: A) => S,
    initArg: any,
    init?: (arg: any) => S,
  ): [S, (action: A) => void] {
    const s = slot("state", () => {
      const st: Record<string, any> = {
        v: init ? init(initArg) : initArg,
        reducer,
        sig: signature(initArg),
        ver: codeVersion,
        touched: false,
      };
      st.set = (action: A) => {
        const next = st.reducer(st.v, action);
        st.touched = true;
        if (!objectIs(next, st.v)) {
          st.v = next;
          dirty = true;
        }
      };
      return st;
    });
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
      s.deps = deps || null;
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

  function useEffect(fn: () => void | (() => void), deps?: readonly any[]): void {
    const s = slot("effect", () => ({ deps: null, cleanup: null, fn: null, ran: false }));
    if (!s.ran || depsChanged(s.deps, deps)) {
      s.fn = fn;
      s.deps = deps || null;
      arrPush(pendingEffects, s);
    }
  }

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

  function flushEffects(): void {
    const list = pendingEffects;
    pendingEffects = [];
    const before = origin;
    origin = "effect";
    try {
      for (let i = 0; i < list.length; i++) {
        const s = list[i]!;
        runCleanup(s);
        s.ran = true;
        s.cleanup = s.fn();
      }
    } finally {
      origin = before;
    }
  }

  function unmount(inst: ComponentInstance): void {
    for (let i = 0; i < inst.hooks.length; i++) {
      if (inst.hooks[i]!.kind === "effect") runCleanup(inst.hooks[i]!);
    }
  }

  function sweep(): void {
    mapForEach(instances, (inst, path) => {
      if (inst.gen !== gen) {
        unmount(inst);
        mapDelete(instances, path);
      }
    });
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

  // ---- V1 legacy useSharedState (ONLY installed in mode === "v1") -----------
  let legacyShared: Record<string, any> = createNullObj();
  function useSharedState(key: string, init: any): [any, (action: any) => void] {
    if (typeof key !== "string" || key === "") {
      throw new ErrorC("useSharedState(key, initial): key must be a non-empty string");
    }
    const s = slot("shared", () => {
      const st: Record<string, any> = { key, initV: undefined, ver: -1 };
      st.set = (action: any) => {
        const k = st.key as string;
        if (origin !== "event") {
          denied("sharedState", k);
          return;
        }
        const prev = hasOwn(legacyShared, k) ? legacyShared[k] : st.initV;
        const next = typeof action === "function" ? action(prev) : action;
        const json = jsonStringify(next === undefined ? null : next);
        if (typeof json !== "string") {
          throw new ErrorC('useSharedState("' + k + '"): value must be JSON-serializable');
        }
        const had = hasOwn(legacyShared, k);
        const old = legacyShared[k];
        legacyShared[k] = jsonParse(json);
        const whole = jsonStringify(legacyShared);
        if (whole.length > SHARED_MAX) {
          if (had) legacyShared[k] = old;
          else delete legacyShared[k];
          throw new ErrorC("useSharedState: total state exceeds " + SHARED_MAX + " characters");
        }
        dirty = true;
        if (typeof hostSharedWrite === "function") hostSharedWrite(whole);
      };
      return st;
    });
    s.key = key;
    if (s.ver !== codeVersion) {
      s.ver = codeVersion;
      s.initV = typeof init === "function" ? init() : init;
    }
    return [hasOwn(legacyShared, key) ? legacyShared[key] : s.initV, s.set];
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

  function cloneSafe(val: any): any {
    if (val === null || typeof val !== "object") return val;
    try {
      return jsonParse(jsonStringify(val));
    } catch {
      return val;
    }
  }

  function emitSharedOp(stateName: string, opObj: Record<string, any>, ifSeq?: number | null): boolean {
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
      throw new ErrorC(
        'Unknown shared state "' +
          StringC(name) +
          '". Declare it in `export const shared = { ... }` at the top of the file.',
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
        value: st ? st.value : null,
        seq,
        updatedBy: st ? st.updatedBy ?? null : null,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        set: (value: any, ifSeq?: number | null) => emitSharedOp(name, { type: "set", value }, ifSeq),
      });
    }

    if (kind === "perUser") {
      const mine = st ? st.mine ?? null : null;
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
        seq,
        redacted,
        pending,
        locked,
        canWrite,
        lastError,
        conflict,
        append: (item: any, opts?: { afterId?: string | null; beforeId?: string | null }) => {
          const op: Record<string, any> = { type: "append", item };
          if (opts && opts.afterId !== undefined) op.afterId = opts.afterId;
          if (opts && opts.beforeId !== undefined) op.beforeId = opts.beforeId;
          return emitSharedOp(name, op);
        },
        update: (id: string, item: any, ifSeq?: number | null) =>
          emitSharedOp(name, { type: "update", id, item }, ifSeq),
        remove: (id: string) => emitSharedOp(name, { type: "remove", id }),
        move: (id: string, opts?: { afterId?: string | null; beforeId?: string | null }) => {
          const op: Record<string, any> = { type: "move", id };
          if (opts && opts.afterId !== undefined) op.afterId = opts.afterId;
          if (opts && opts.beforeId !== undefined) op.beforeId = opts.beforeId;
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
    if (val.$el === true) return true;
    if (isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (isElementOrElementArray(val[i], depth + 1)) return true;
      }
    }
    return false;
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

  function escapeV1Key(key: string): string {
    return strIndexOf(key, "~") < 0 && strIndexOf(key, "/") < 0
      ? key
      : strReplace(strReplace(key, /~/g, "~0"), /\//g, "~1");
  }

  function formatV2KeySegment(key: string): string {
    return reTest(SAFE_KEY_SEG_RE, key) ? "k_" + key : "k_" + fnvHex(key);
  }

  function serializeV1Props(props: Record<string, any>, tag: string, id: string): {
    p: Record<string, any>;
    e: Record<string, number> | null;
  } {
    const p: Record<string, any> = createNullObj();
    let ev: Record<string, number> | null = null;
    const keys = ownKeys(props);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      if (k === "key" || k === "children") continue;
      const v = props[k];
      const t = typeof v;
      if (t === "function") {
        const name = eventName(k);
        if (name === null) {
          note("PROP_DROPPED", "<" + tag + '>: function prop "' + k + '" is not an event handler', id);
          continue;
        }
        arrPush(v1Building, v);
        if (ev === null) ev = createNullObj();
        ev[name] = v1Building.length - 1;
      } else if (v && v.$evt === true) {
        p[k] = StringC(v);
      } else if (t === "string" || t === "number" || t === "boolean") {
        p[k] = v;
      } else if (v && t === "object" && !v.$el) {
        try {
          p[k] = jsonParse(jsonStringify(v));
        } catch {
          // Ignore non-serializable object prop.
        }
      }
    }
    return { p, e: ev };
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
        const handlerId = makeV2HandlerId(nodeId, name);
        v2Building[handlerId] = { fn: v, nodeId };
        if (ev === null) ev = createNullObj();
        ev[name] = handlerId;
      } else if (isComponent && isElementOrElementArray(v, 0)) {
        if (!reTest(SAFE_SLOT_RE, k) || k === "__proto__" || k === "constructor" || k === "prototype") {
          note("PROP_DROPPED", "<" + tag + '>: invalid slot prop name "' + k + '"', nodeId);
          continue;
        }
        const slotOut: any[] = [];
        emit(v, nodeId + ":s_" + k, slotOut, depth + 1);
        if (slots === null) slots = createNullObj();
        slots[k] = slotOut;
      } else if (v && v.$evt === true) {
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
        } else {
          note("PROP_DROPPED", "<" + tag + '>: non-primitive array prop "' + k + '" dropped', nodeId);
        }
      } else if (k === "style" && v && t === "object" && !v.$el && !isArray(v)) {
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
      } else {
        note("PROP_DROPPED", "<" + tag + '>: object prop "' + k + '" is not a valid V2 prop', nodeId);
      }
    }

    return { p, e: ev, s: slots };
  }

  function emit(node: any, path: string, out: any[], depth: number): void {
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
        const hasKey = child && child.$el && child.key != null;
        let seg =
          mode === "v2"
            ? hasKey
              ? formatV2KeySegment(child.key)
              : "n" + StringC(i)
            : hasKey
              ? "k:" + escapeV1Key(child.key)
              : "n:" + StringC(i);
        if (used[seg] === true) {
          note("DUPLICATE_KEY", 'Duplicate sibling key "' + strSlice(StringC(child && child.key), 0, 60) + '"');
          seg = mode === "v2" ? "n" + StringC(i) : "n:" + StringC(i);
        }
        used[seg] = true;
        const childPath = mode === "v2" ? (path ? path + ":" + seg : seg) : path + "/" + seg;
        emit(child, childPath, out, depth);
      }
      return;
    }
    if (node.$evt === true) {
      arrPush(out, StringC(node));
      return;
    }
    if (!node.$el) throw new ErrorC("Objects are not valid as a UI child");
    if (++nodeCount > MAX_NODES) throw new ErrorC("UI tree is too large");

    const type = node.type;
    if (type === FRAGMENT) {
      emit(node.children, path, out, depth + 1);
      return;
    }
    if (typeof type === "function") {
      const name = type.name || "Anonymous";
      let inst = mapGet(instances, path);
      if (!inst || inst.name !== name) {
        if (inst) unmount(inst);
        inst = { name, hooks: [], gen };
        mapSet(instances, path, inst);
      }
      inst.gen = gen;
      const props: Record<string, any> = {};
      const pks = ownKeys(node.props);
      for (let i = 0; i < pks.length; i++) {
        const k = pks[i]!;
        if (k !== "key") props[k] = node.props[k];
      }
      if (node.children.length > 0) {
        props.children = node.children.length === 1 ? node.children[0] : node.children;
      }
      const prevCur = cur;
      const prevIdx = hookIdx;
      let res: any;
      cur = inst;
      hookIdx = 0;
      try {
        res = type(props);
      } finally {
        cur = prevCur;
        hookIdx = prevIdx;
      }
      const nextPath = mode === "v2" ? (path ? path + ":r" : "r") : path + "/r";
      emit(res, nextPath, out, depth + 1);
      return;
    }

    const isComponent = typeof type !== "string";
    const tag = isComponent ? (type && typeof type.$host === "string" ? type.$host : "?") : type;

    if (mode === "v2") {
      const nodeId = makeV2NodeId(path || "n0");
      const c: any[] = [];
      emit(node.children, nodeId, c, depth + 1);
      const ser = serializeV2Props(node.props, tag, nodeId, isComponent, depth);
      const el = createNullObj();
      el.id = nodeId;
      el.tag = tag;
      if (ser.p !== null) el.props = ser.p;
      if (ser.s !== null) el.slots = ser.s;
      if (ser.e !== null) el.events = ser.e;
      if (c.length > 0) el.children = c;
      arrPush(out, el);
      return;
    }

    const c: any[] = [];
    emit(node.children, path, c, depth + 1);
    const ser = serializeV1Props(node.props, tag, path);
    const el = createNullObj();
    el.id = path;
    el.kind = isComponent ? "component" : "html";
    el.tag = tag;
    el.props = ser.p;
    el.children = c;
    if (ser.e !== null) el.events = ser.e;
    arrPush(out, el);
  }

  function renderTree(): Record<string, any> {
    if (!root) throw new ErrorC("Nothing loaded");
    let out: any[] = [];
    let loops = 0;
    try {
      do {
        dirty = false;
        cur = null;
        hookIdx = 0;
        gen++;
        v1Building = [];
        v2Building = createNullObj();
        usedV2NodeIds = createNullObj();
        pendingEffects = [];
        nodeCount = 0;
        frameTextChars = 0;
        textLimitNoted = false;
        notes = [];
        colorSchemeUsed = false;
        out = [];
        origin = "render";
        emit([h(root, null)], "", out, 0);
        origin = "none";
        sweep();
        flushEffects();
      } while (dirty && ++loops < 10);
    } catch (e) {
      cur = null;
      root = goodRoot;
      origin = "none";
      throw e;
    }
    goodRoot = root;
    if (mode === "v2") {
      v2Handlers = v2Building;
    } else {
      v1Handlers = v1Building;
    }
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
    return frame;
  }

  // ---- host-ticked timers ---------------------------------------------------
  const MIN_DELAY = 4;
  const MAX_TIMERS = 64;
  const timers = new MapC<number, TimerRecord>();
  let nextTimerId = 1;
  let loading = 0;
  let runningTimer = 0;

  function addTimer(fn: any, delay: any, every: boolean, raf: boolean): number {
    if (typeof fn !== "function") return 0;
    let ms = NumberC(delay);
    if (!(ms >= MIN_DELAY)) ms = MIN_DELAY;
    const id = nextTimerId++;
    mapSet(timers, id, {
      fn,
      at: raf ? 0 : hostNow!() + ms,
      every: every ? ms : 0,
      raf,
      load: loading,
    });
    while (mapSize(timers) > MAX_TIMERS) {
      const oldest = mapFirstKey(timers);
      if (oldest !== undefined) mapDelete(timers, oldest);
    }
    return id;
  }

  function clearTimer(id: number): void {
    mapDelete(timers, id);
  }

  G.setTimeout = (fn: any, ms?: any) => addTimer(fn, ms, false, false);
  G.setInterval = (fn: any, ms?: any) => addTimer(fn, ms, true, false);
  G.requestAnimationFrame = (fn: any) => addTimer(fn, 0, false, true);
  G.clearTimeout = G.clearInterval = G.cancelAnimationFrame = clearTimer;
  G.performance = { now: () => hostNow!() };

  function schedule(): { raf: boolean; nextAt: number | null; count: number } {
    let next: number | null = null;
    let raf = false;
    mapForEach(timers, (t) => {
      if (t.raf) {
        if (!motionReduced) raf = true;
      } else if (next === null || t.at < next) {
        next = t.at;
      }
    });
    const out = createNullObj() as { raf: boolean; nextAt: number | null; count: number };
    out.raf = raf;
    out.nextAt = next;
    out.count = mapSize(timers);
    return out;
  }

  // ---- host-only entry points -----------------------------------------------
  entry("__defineHosts", (json: string) => {
    const names = jsonParse(json) as string[];
    const upperRe = /^[A-Z]/;
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      if (reTest(upperRe, n)) {
        G[n] = freeze({ $host: n });
      }
    }
  });

  if (mode === "v1") {
    entry("__setShared", (json: string) => {
      const next = jsonParse(json);
      if (!next || typeof next !== "object" || isArray(next)) return "";
      if (jsonStringify(next) === jsonStringify(legacyShared)) return "";
      const fresh = createNullObj();
      const ks = ownKeys(next);
      for (let i = 0; i < ks.length; i++) fresh[ks[i]!] = next[ks[i]!];
      legacyShared = fresh;
      cur = null;
      dirty = false;
      return root ? safeJsonStringify(renderTree()) : "";
    });
  } else {
    entry("__setSharedV2", (json: string, shouldRender: number) => {
      if (!applySharedV2Payload(json)) return "";
      cur = null;
      dirty = false;
      return shouldRender !== 0 && root ? safeJsonStringify(renderTree()) : "";
    });
  }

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

  entry("__tick", (nowMs: number) => {
    if (runningTimer) {
      mapDelete(timers, runningTimer);
      runningTimer = 0;
    }
    cur = null;
    dirty = false;
    const due: number[] = [];
    mapForEach(timers, (t, id) => {
      if (t.raf ? !motionReduced : t.at <= nowMs) arrPush(due, id);
    });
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
        t.fn(t.raf ? nowMs : undefined);
      } catch (e: any) {
        hostLog!("error", "timer callback: " + (e && e.message ? e.message : StringC(e)));
      }
      origin = "none";
      runningTimer = 0;
    }
    const frame = dirty && root ? renderTree() : null;
    const s: Record<string, any> = schedule();
    s.frame = frame;
    s.ranTimer = ranTimer;
    return safeJsonStringify(s);
  });

  // Unknown capitalized JSX tags resolve to a host marker so sanitizer emits UNSUPPORTED_COMPONENT.
  const scope = new ProxyC(createNullObj(), {
    has: (_t, k) => typeof k === "string" && jsxNames[k] === true && !hasOwn(G, k),
    get: (_t, k) => (typeof k === "string" ? { $host: k } : undefined),
  });

  function requireStub(name: string): never {
    throw new ErrorC(
      'import is not supported in Sprout UI code (tried to import "' +
        name +
        '"). React hooks and registered components are globals.',
    );
  }

  entry("__load", (code: string, requireDefault: number) => {
    let m: RegExpExecArray | null;
    const tags = createNullObj();
    const tagRe = /\b(?:__)?h\(\s*([A-Z][\w$]*)\s*[,)]/g;
    while ((m = reExec(tagRe, code)) !== null) {
      tags[m[1]!] = true;
    }
    jsxNames = tags;

    const names: string[] = [];
    const fnRe = /^[ \t]?(?:async[ \t]+)?(?:function[ \t]+|(?:const|let|var)[ \t]+)([A-Z][\w$]*)/gm;
    while ((m = reExec(fnRe, code)) !== null) {
      arrPush(names, m[1]!);
    }
    const checks: string[] = [];
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      arrPush(checks, "typeof " + n + " === 'function' ? " + n + " : undefined");
    }
    const tail = "\n;return [" + arrJoin(checks, ",") + "];";
    // NOTE: Neither `exports.shared`, `exports.wake`, `exports.fallbackTemplate`, nor
    // `exports.catalogVersion` is ever read here; static extraction is the sole truth.
    const exportsObj: Record<string, any> = {};
    const moduleObj = { exports: exportsObj };
    const fn = new FunctionC(
      "exports",
      "module",
      "require",
      "__scope",
      "with (__scope) {\n" + code + tail + "\n}",
    );

    mapForEach(timers, (t, id) => {
      if (t.load) mapDelete(timers, id);
    });

    let cands: any;
    loading = 1;
    origin = "module";
    try {
      cands = fn(exportsObj, moduleObj, requireStub, scope);
    } finally {
      loading = 0;
      origin = "none";
    }

    let next: any = typeof exportsObj.default === "function" ? exportsObj.default : null;
    if (!next && requireDefault) throw new ErrorC("Waiting for default export");
    if (!next && isArray(cands)) {
      for (let i = cands.length - 1; !next && i >= 0; i--) {
        if (typeof cands[i] === "function") next = cands[i];
      }
    }
    if (!next) throw new ErrorC("No root component: export default a function component");
    root = next;
    codeVersion++;
  });

  function noop(): void {}
  function makeEvent(d: Record<string, any>): Record<string, any> {
    const value = typeof d.value === "string" ? d.value : undefined;
    const checked = typeof d.checked === "boolean" ? d.checked : undefined;
    const target = { value, checked };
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

  entry("__dispatch", (id: string | number, argsJson: string) => {
    let fn: ((...args: any[]) => any) | undefined;
    let sourceNodeId: string | null = null;
    if (mode === "v2") {
      const entryRec = typeof id === "string" && hasOwn(v2Handlers, id) ? v2Handlers[id] : undefined;
      if (entryRec) {
        fn = entryRec.fn;
        sourceNodeId = entryRec.nodeId;
      }
    } else {
      const idx = typeof id === "number" ? id : NumberC(id);
      if (hasOwn(v1Handlers, StringC(idx))) fn = v1Handlers[idx];
    }
    if (typeof fn !== "function") return "";

    cur = null;
    dirty = false;
    const args = jsonParse(argsJson) as any[];
    for (let i = 0; i < args.length; i++) {
      if (args[i] && typeof args[i] === "object" && args[i].$event) {
        args[i] = makeEvent(args[i].$event);
      }
    }
    origin = "event";
    activeSourceNodeId = sourceNodeId;
    try {
      rApply(fn, undefined, args);
    } finally {
      origin = "none";
      activeSourceNodeId = null;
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

  const sendFn = (payload: any): void => {
    if (origin !== "event") {
      denied("host.chat.send", payload && payload.action ? payload.action : "");
      return;
    }
    if (!payload || typeof payload !== "object" || isArray(payload)) {
      throw new ErrorC("host.chat.send({ text?, action?, data? }): expected an object");
    }
    const out = createNullObj();
    const hasText = typeof payload.text === "string" && strTrim(payload.text).length > 0;
    const hasAction = typeof payload.action === "string" && strTrim(payload.action).length > 0;
    if (!hasText && !hasAction) {
      throw new ErrorC("host.chat.send: provide non-empty text or action");
    }
    if (payload.text !== undefined) {
      if (typeof payload.text !== "string") throw new ErrorC("host.chat.send: text must be a string");
      if (payload.text.length > CHAT_TEXT_MAX) {
        throw new ErrorC("host.chat.send: text exceeds " + CHAT_TEXT_MAX + " characters");
      }
      out.text = payload.text;
    }
    if (payload.action !== undefined) {
      if (typeof payload.action !== "string" || payload.action.length > 120) {
        throw new ErrorC("host.chat.send: invalid action");
      }
      out.action = payload.action;
    }
    if (payload.data !== undefined) {
      const dataJson = jsonStringify(payload.data);
      if (typeof dataJson !== "string") throw new ErrorC("host.chat.send: data must be JSON-serializable");
      out.data = jsonParse(dataJson);
    }
    const whole = jsonStringify(out);
    if (whole.length > CHAT_PAYLOAD_MAX) {
      throw new ErrorC("host.chat.send: payload exceeds " + CHAT_PAYLOAD_MAX + " characters");
    }
    if (typeof hostChatSend === "function") hostChatSend(whole);
  };

  const hostChat = mode === "v2" ? freeze({ draft: draftFn }) : freeze({ draft: draftFn, send: sendFn });
  const hostApi = freeze({
    chat: hostChat,
    openLink: (url: any) => {
      if (origin !== "event") {
        denied("host.openLink", url);
        return;
      }
      if (typeof url !== "string") throw new ErrorC("host.openLink(url): url must be a string");
      if (typeof hostOpenLink === "function") hostOpenLink(url);
    },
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
          arrPush(parts, jsonStringify(a));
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
  G.console = {
    log: logger("log"),
    info: logger("log"),
    warn: logger("warn"),
    error: logger("error"),
    debug: logger("log"),
  };

  const hooks: Record<string, any> = {
    useState,
    useChatContext,
    useReducer,
    useMemo,
    useCallback,
    useRef,
    useEffect,
    useReducedMotion,
    useColorScheme,
  };
  if (mode === "v2") {
    hooks.useShared = useShared;
  } else {
    hooks.useSharedState = useSharedState;
  }

  G.h = h;
  G.__h = h;
  G.__F = FRAGMENT;
  G.Fragment = FRAGMENT;
  G.React = { createElement: h, Fragment: FRAGMENT };
  const hookNames = ownKeys(hooks);
  for (let i = 0; i < hookNames.length; i++) {
    const hn = hookNames[i]!;
    G[hn] = hooks[hn];
    G.React[hn] = hooks[hn];
  }
}
