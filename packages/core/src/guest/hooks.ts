/**
 * Micro-React hooks, effect lifecycle, subtree unmounting, and host context hooks.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import { GUEST_LIMITS } from "./types.js";
import type {
  ComponentInstance,
  ContextObj,
  GuestCoreHelpers,
  GuestPrimordials,
  GuestState,
  HookSlot,
  HostBridge,
} from "./types.js";

export interface GuestHooksModule {
  hooks: Record<string, any>;
  runCleanup: (s: HookSlot) => void;
  flushEffects: () => void;
  unmount: (inst: ComponentInstance) => void;
  unmountSubtree: (prefix: string) => void;
  sweep: () => void;
}

export function createHooksModule(
  p: GuestPrimordials,
  state: GuestState,
  bridge: HostBridge,
  helpers: GuestCoreHelpers,
): GuestHooksModule {
  function runCleanup(s: HookSlot): void {
    const c = s.cleanup;
    s.cleanup = null;
    if (typeof c === "function") {
      const before = state.origin;
      state.origin = "effect";
      try {
        c();
      } finally {
        state.origin = before;
      }
    }
  }

  function slot(kind: string, make: () => Record<string, any>): HookSlot {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    const i = state.hookIdx++;
    let s = state.cur.hooks[i];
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
      state.cur.hooks[i] = s;
    }
    return s;
  }

  function depsChanged(a: readonly any[] | null, b: readonly any[] | undefined): boolean {
    if (!a || !b || a.length !== b.length) return true;
    for (let i = 0; i < a.length; i++) {
      if (!p.objectIs(a[i], b[i])) return true;
    }
    return false;
  }

  function signature(v: any): string {
    if (typeof v === "function") return "fn:" + p.StringC(v);
    try {
      return helpers.safeJsonStringify(v);
    } catch {
      return "?";
    }
  }

  function useReducer<S, A>(
    reducer: (state: S, action: A) => S,
    initArg: any,
    init?: (arg: any) => S,
  ): [S, (action: A) => void] {
    const owner = state.cur!;
    const s = slot("state", () => {
      const st: Record<string, any> = {
        v: init ? init(initArg) : initArg,
        reducer,
        sig: signature(initArg),
        ver: state.codeVersion,
        touched: false,
        owner,
      };
      st.set = (action: A) => {
        if (st.owner && st.owner.unmounted) return;
        const next = st.reducer(st.v, action);
        if (!p.objectIs(next, st.v)) {
          st.v = next;
          st.touched = true;
          if (state.isRenderingComponent && state.cur === st.owner) {
            state.renderPhaseUpdate = true;
          } else {
            state.dirty = true;
          }
        }
      };
      return st;
    });
    s.owner = owner;
    if (s.ver !== state.codeVersion) {
      s.ver = state.codeVersion;
      const sig = signature(initArg);
      if (sig !== s.sig) {
        s.sig = sig;
        if (!s.touched) s.v = init ? init(initArg) : initArg;
      }
    }
    s.reducer = reducer;
    return [s.v, s.set];
  }

  function stateReducer<S>(prev: S, action: S | ((prevState: S) => S)): S {
    return typeof action === "function" ? (action as (prevState: S) => S)(prev) : action;
  }

  function useState<S>(init: S | (() => S)): [S, (action: S | ((prevState: S) => S)) => void] {
    return useReducer(stateReducer, init, (v: any) => (typeof v === "function" ? v() : v));
  }

  function useMemo<T>(fn: () => T, deps?: readonly any[]): T {
    const s = slot("memo", () => ({ deps: null, v: undefined, ver: -1 }));
    if (s.ver !== state.codeVersion || depsChanged(s.deps, deps)) {
      s.v = fn();
      s.deps = deps ? p.arrSlice(deps) : null;
      s.ver = state.codeVersion;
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
      ver: state.codeVersion,
    }));
    if (s.ver !== state.codeVersion) {
      s.ver = state.codeVersion;
      const sig = signature(init);
      if (sig !== s.sig) {
        s.sig = sig;
        if (p.objectIs(s.ref.current, s.init)) s.ref.current = init;
        s.init = init;
      }
    }
    return s.ref;
  }

  function useId(): string {
    const s = slot("id", () => ({ id: "sp_id_" + p.StringC(state.idCounter++) }));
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
      s.pendingDeps = deps ? p.arrSlice(deps) : null;
      if (!s.queued) {
        s.queued = true;
        p.arrPush(state.pendingEffects, s);
      }
    }
  }

  function useLayoutEffect(fn: () => void | (() => void), deps?: readonly any[]): void {
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- micro-React useLayoutEffect forwards caller deps.
    useEffect(fn, deps);
  }

  function useContext<T>(ctxObj: ContextObj<T>): T {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    if (!ctxObj || typeof ctxObj !== "object" || !p.hasOwn(ctxObj, "$ctx") || ctxObj.$ctx !== true) {
      throw new p.TypeErrorC("useContext requires a Context object created by createContext");
    }
    const stack = ctxObj._stack;
    return stack.length > 0 ? stack[stack.length - 1]! : ctxObj._defaultValue;
  }

  function useTransition(): [boolean, (fn: () => void) => void] {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    return [
      false,
      (fn: () => void) => {
        if (typeof fn === "function") fn();
      },
    ];
  }

  function useDeferredValue<T>(value: T): T {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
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
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    if (typeof label !== "string" || label.length === 0 || label.length > 64) return;
    if (label === "__proto__" || label === "constructor" || label === "prototype") return;
    if (!p.hasOwn(state.semanticValues, label) && state.semanticCount >= GUEST_LIMITS.MAX_SEMANTIC_VALUES) return;
    const cloned = helpers.cloneBoundedJsonValue(value, 0, { count: 0 });
    if (cloned === undefined) return;
    if (!p.hasOwn(state.semanticValues, label)) state.semanticCount++;
    state.semanticValues[label] = cloned;
  }

  function useChatContext(): string | null {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    return state.chatContext;
  }

  function useHostData(): any {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    return state.hostData;
  }

  function useReducedMotion(): boolean {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    return state.motionReduced;
  }

  function useColorScheme(): "light" | "dark" {
    if (!state.cur) throw new p.ErrorC("Hooks can only be called inside a component");
    state.colorSchemeUsed = true;
    return state.colorScheme;
  }

  function flushEffects(): void {
    const list = state.pendingEffects;
    state.pendingEffects = [];
    const before = state.origin;
    state.origin = "effect";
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
      state.origin = before;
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
          bridge.log("error", "effect cleanup: " + (err && err.message ? err.message : p.StringC(err)));
        }
      }
    }
  }

  function unmountSubtree(prefix: string): void {
    const matchPrefix = prefix + ":";
    const toRemove: string[] = [];
    p.mapForEach(state.instances, (_inst, path) => {
      if (path === prefix || p.strStartsWith(path, matchPrefix)) {
        p.arrPush(toRemove, path);
      }
    });
    for (let i = 0; i < toRemove.length; i++) {
      const path = toRemove[i]!;
      const inst = p.mapGet(state.instances, path);
      p.mapDelete(state.instances, path);
      if (inst) unmount(inst);
    }
  }

  function sweep(): void {
    const dead: string[] = [];
    p.mapForEach(state.instances, (inst, path) => {
      if (inst.gen !== state.gen) p.arrPush(dead, path);
    });
    for (let i = 0; i < dead.length; i++) {
      const path = dead[i]!;
      const inst = p.mapGet(state.instances, path);
      p.mapDelete(state.instances, path);
      if (inst) unmount(inst);
    }
  }

  return {
    hooks: {
      useState,
      useChatContext,
      useHostData,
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
      useSemanticValue,
    },
    runCleanup,
    flushEffects,
    unmount,
    unmountSubtree,
    sweep,
  };
}
