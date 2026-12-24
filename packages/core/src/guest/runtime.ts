/**
 * Hardened micro-React guest runtime executed inside QuickJS (compiled to ES2020 IIFE
 * by `scripts/build.mjs` and verified byte-for-byte against drift in unit tests).
 *
 * Orchestrates primordial capture, host bridge wiring, micro-React JSX/hooks/shared-state,
 * virtual tree rendering, host-ticked timers, virtual/CDN module loading, host-only entry
 * points, frozen `host` API, locked agent globals, and optional QuickJS realm lockdown.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import { MAX_SNAPSHOT_BYTES } from "@sprout-build/protocol";
import { GUEST_ENTRY } from "../constants.js";
import { createEventHelpers } from "./events.js";
import { createHooksModule } from "./hooks.js";
import {
  capturePrimordials,
  createCoreHelpers,
  createReservedGlobals,
  extractHostBridge,
} from "./intrinsics.js";
import { createJsxPrimitives } from "./jsx.js";
import { applyGuestLockdown } from "./lockdown.js";
import { createGuestModuleLoader } from "./modules.js";
import { createRendererModule } from "./renderer.js";
import { scanModuleIdentifiers } from "./scanner.js";
import { createSharedStateModule } from "./sharedState.js";
import { createTimersModule } from "./timers.js";
import { GUEST_LIMITS } from "./types.js";
import type {
  ComponentInstance,
  GuestGlobal,
  GuestState,
  InstallGuestRuntimeOptions,
} from "./types.js";

export type { GuestGlobal, InstallGuestRuntimeOptions };

const HOST_COMPONENT_NAME_RE = /^[A-Z][A-Za-z0-9_]*$/;

export function installGuestRuntime(
  G: GuestGlobal,
  opts: InstallGuestRuntimeOptions = {},
): void {
  const doLockdown = opts.lockdown === true;

  const p = capturePrimordials();
  const bridge = extractHostBridge(G, p);
  const { reservedGlobals, reservedCtorToName } = createReservedGlobals(G, p);
  const helpers = createCoreHelpers(p);

  const state: GuestState = {
    origin: "none",
    activeSourceNodeId: null,
    instances: new p.MapC<string, ComponentInstance>(),
    prevHostTags: new p.MapC<string, string>(),
    nextHostTags: new p.MapC<string, string>(),
    registeredHostComponents: p.createNullObj(),
    v2Handlers: p.createNullObj(),
    v2Building: p.createNullObj(),
    v2HandlerCount: 0,
    usedV2NodeIds: p.createNullObj(),
    root: null,
    rootName: "",
    goodRoot: null,
    cur: null,
    hookIdx: 0,
    isRenderingComponent: false,
    renderPhaseUpdate: false,
    dirty: false,
    gen: 0,
    pendingEffects: [],
    nodeCount: 0,
    codeVersion: 0,
    frameSeq: 0,
    idCounter: 0,
    notes: [],
    semanticValues: p.createNullObj(),
    semanticCount: 0,
    colorSchemeUsed: false,
    frameTextChars: 0,
    textLimitNoted: false,
    handlerLimitNoted: false,
    chatContext: null,
    hostData: null,
    pendingInvokes: p.createNullObj(),
    pendingInvokeCount: 0,
    motionReduced: false,
    colorScheme: "light",
    loading: 0,
  };

  function denied(what: string, detail?: string): void {
    if (typeof bridge.denied === "function") {
      bridge.denied(what, state.origin, p.strSlice(p.StringC(detail || ""), 0, 200));
    } else {
      bridge.log("warn", what + " blocked from " + state.origin + ": only user event handlers may perform this action");
    }
  }

  function entry(name: string, fn: (...args: any[]) => any): void {
    const guarded = function (a?: any, b?: any, c?: any, d?: any, e?: any, f?: any): any {
      if (bridge.enter(name) !== 1) throw new p.ErrorC(name + " is host-only");
      bridge.resetAlloc();
      state.origin = "none";
      state.activeSourceNodeId = null;
      try {
        return fn(a, b, c, d, e, f);
      } finally {
        state.origin = "none";
        state.activeSourceNodeId = null;
      }
    };
    if (typeof bridge.registerEntry === "function") {
      bridge.registerEntry(name, guarded);
    } else {
      p.defineProp(G, name, {
        value: guarded,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
  }

  const jsx = createJsxPrimitives(p, state, reservedCtorToName);
  const events = createEventHelpers(p);
  const hooksMod = createHooksModule(p, state, bridge, helpers);
  const sharedMod = createSharedStateModule(p, state, bridge, helpers, denied);
  const renderer = createRendererModule(p, state, jsx, hooksMod, events, helpers);
  const timersMod = createTimersModule(p, state, bridge);

  const hooks: Record<string, any> = {
    ...hooksMod.hooks,
    useShared: sharedMod.useShared,
  };

  const reactNamespace: Record<string, any> = {
    createElement: jsx.h,
    cloneElement: jsx.cloneElement,
    isValidElement: jsx.isValidElement,
    Fragment: jsx.FRAGMENT,
    StrictMode: jsx.FRAGMENT,
    ErrorBoundary: jsx.ERROR_BOUNDARY,
    Children: jsx.Children,
    forwardRef: jsx.forwardRef,
    memo: jsx.memo,
    createContext: jsx.createContext,
    jsx: jsx.jsxFactory,
    jsxs: jsx.jsxFactory,
  };
  const hookNames = p.ownKeys(hooks);
  for (let i = 0; i < hookNames.length; i++) {
    const hn = hookNames[i]!;
    reactNamespace[hn] = hooks[hn];
  }
  p.freeze(reactNamespace);

  const modulesMod = createGuestModuleLoader(p, state, jsx, reactNamespace);

  // ---- host-only entry points -----------------------------------------------
  entry(GUEST_ENTRY.DESCRIBE_ERROR, (err: any) => helpers.describeError(err));

  entry(GUEST_ENTRY.DEFINE_HOSTS, (json: string) => {
    const names = p.jsonParse(json) as string[];
    for (let i = 0; i < names.length; i++) {
      const n = names[i]!;
      if (p.reTest(HOST_COMPONENT_NAME_RE, n)) {
        const marker = p.freeze({ $host: n });
        state.registeredHostComponents[n] = marker;
        if (!p.hasOwn(reservedGlobals, n)) {
          p.defineProp(G, n, {
            value: marker,
            writable: false,
            configurable: true,
            enumerable: true,
          });
        }
      }
    }
  });

  entry(GUEST_ENTRY.SET_IMPORTS_ENABLED, (enabled: number) => {
    modulesMod.setImportsEnabled(enabled === 1);
  });

  entry(GUEST_ENTRY.REGISTER_MODULES, (json: string) => {
    modulesMod.registerModules(json);
  });

  entry(GUEST_ENTRY.REGISTER_VIRTUAL_MODULES, (json: string) => {
    modulesMod.registerVirtualModules(json);
  });

  entry(GUEST_ENTRY.SET_SHARED_V2, (json: string, shouldRender: number) => {
    if (!sharedMod.applySharedV2Payload(json)) return "";
    state.cur = null;
    state.dirty = false;
    return shouldRender !== 0 && state.root ? helpers.safeJsonStringify(renderer.renderTree()) : "";
  });

  entry(GUEST_ENTRY.SET_CHAT_CONTEXT, (value: any) => {
    const next = typeof value === "string" ? p.strSlice(value, 0, GUEST_LIMITS.CHAT_TEXT_MAX) : null;
    if (next === state.chatContext) return "";
    state.chatContext = next;
    state.cur = null;
    state.dirty = false;
    return state.root ? helpers.safeJsonStringify(renderer.renderTree()) : "";
  });

  // Fresh `JSON.parse` output: acyclic plain objects/arrays only.
  function deepFreeze(v: any): any {
    if (v !== null && typeof v === "object") {
      p.freeze(v);
      const ks = p.ownKeys(v);
      for (let i = 0; i < ks.length; i++) deepFreeze(v[ks[i]!]);
    }
    return v;
  }

  // Host-side `SproutRuntime.setHostData` dedups and size-checks; every call here is a real change.
  entry(GUEST_ENTRY.SET_HOST_DATA, (json: any) => {
    state.hostData = typeof json === "string" ? deepFreeze(p.jsonParse(json)) : null;
    // `memo()` components may read host data via `useHostData()` / `host.data` without a prop change.
    p.mapForEach(state.instances, (inst) => {
      inst.memoResult = undefined;
    });
    state.cur = null;
    state.dirty = false;
    return state.root ? helpers.safeJsonStringify(renderer.renderTree()) : "";
  });

  entry(GUEST_ENTRY.SET_MOTION, (reduce: number) => {
    const next = reduce === 1;
    if (next === state.motionReduced) return "";
    state.motionReduced = next;
    state.cur = null;
    state.dirty = false;
    return state.root ? helpers.safeJsonStringify(renderer.renderTree()) : "";
  });

  entry(GUEST_ENTRY.SET_COLOR_SCHEME, (scheme: string) => {
    const next: "light" | "dark" = scheme === "dark" ? "dark" : "light";
    if (next === state.colorScheme) return "";
    state.colorScheme = next;
    if (!state.colorSchemeUsed || !state.root) return "";
    state.cur = null;
    state.dirty = false;
    return helpers.safeJsonStringify(renderer.renderTree());
  });

  // Delivers a host result to a pending `host.invoke()` promise; the host then drains QuickJS
  // pending jobs (resuming `await`ing guest code) and calls FLUSH to render any state changes.
  entry(GUEST_ENTRY.SETTLE_INVOKE, (id: any, json: any) => {
    const key = p.StringC(id);
    if (!p.hasOwn(state.pendingInvokes, key)) return "";
    const resolve = state.pendingInvokes[key]!;
    delete state.pendingInvokes[key];
    state.pendingInvokeCount--;
    let result: any;
    try {
      result = p.jsonParse(typeof json === "string" ? json : "null");
    } catch {
      result = null;
    }
    resolve(
      result && typeof result === "object" && result.ok === true
        ? p.freeze({ ok: true, value: result.value })
        : p.freeze({ ok: false, error: result && typeof result.error === "string" ? result.error : "Host action failed" }),
    );
    return "";
  });

  entry(GUEST_ENTRY.FLUSH, () => {
    state.cur = null;
    return state.dirty && state.root ? helpers.safeJsonStringify(renderer.renderTree()) : "";
  });

  entry(GUEST_ENTRY.SCHEDULE, () => helpers.safeJsonStringify(timersMod.schedule()));
  entry(GUEST_ENTRY.RENDER, () => helpers.safeJsonStringify(renderer.renderTree()));

  entry(GUEST_ENTRY.UNMOUNT, () => {
    timersMod.clearAllTimers();
    const all: ComponentInstance[] = [];
    p.mapForEach(state.instances, (inst) => p.arrPush(all, inst));
    p.mapClear(state.instances);
    p.mapClear(state.prevHostTags);
    for (let i = 0; i < all.length; i++) hooksMod.unmount(all[i]!);
    state.v2Handlers = p.createNullObj();
    state.v2Building = p.createNullObj();
    state.semanticValues = p.createNullObj();
    state.semanticCount = 0;
    state.pendingInvokes = p.createNullObj();
    state.pendingInvokeCount = 0;
    return "";
  });

  entry(GUEST_ENTRY.TICK, (nowMs: number) =>
    helpers.safeJsonStringify(timersMod.runTick(nowMs, renderer.renderTree)),
  );

  entry(GUEST_ENTRY.LOAD, (code: string, requireDefault: number) => {
    const scanned = scanModuleIdentifiers(code, G, p, reservedGlobals);
    const checks: string[] = [];
    for (let i = 0; i < scanned.topLevelCands.length; i++) {
      const n = scanned.topLevelCands[i]!;
      p.arrPush(checks, "typeof " + n + " === 'function' ? " + n + " : undefined");
    }
    const tail = "\n;return [" + p.arrJoin(checks, ",") + "];";

    // NOTE: Neither `exports.shared`, `exports.wake`, nor `exports.fallbackTemplate`
    // is ever read here; static extraction is the sole truth.
    const exportsObj: Record<string, any> = {};
    const moduleObj = { exports: exportsObj };

    const paramNames: string[] = ["exports", "module", "require"];
    const callArgs: any[] = [exportsObj, moduleObj, modulesMod.requireGuest];
    for (let i = 0; i < scanned.unboundTags.length; i++) {
      const tk = scanned.unboundTags[i]!;
      p.arrPush(paramNames, tk);
      p.arrPush(callArgs, p.freeze({ $host: tk }));
    }
    // Line 1 of body is `"use strict";` -> `code` starts on line 4 of QuickJS stack (LOAD_LINES_BEFORE = 3).
    const body = '"use strict";\n' + code + tail;
    const fnArgs: string[] = [];
    for (let i = 0; i < paramNames.length; i++) p.arrPush(fnArgs, paramNames[i]!);
    p.arrPush(fnArgs, body);
    const fn = p.rConstruct(p.FunctionC, fnArgs) as (...args: any[]) => any;

    timersMod.clearLoadTimers();

    let cands: any;
    state.loading = 1;
    state.origin = "module";
    try {
      cands = p.rApply(fn, undefined, callArgs);
    } finally {
      state.loading = 0;
      state.origin = "none";
    }

    let next: any =
      p.hasOwn(exportsObj, "default") && jsx.isCallableComponent(exportsObj.default)
        ? exportsObj.default
        : moduleObj.exports !== exportsObj && jsx.isCallableComponent(moduleObj.exports)
          ? moduleObj.exports
          : null;
    if (!next && requireDefault) throw new p.ErrorC("Waiting for default export");
    if (!next && p.isArray(cands)) {
      for (let i = cands.length - 1; !next && i >= 0; i--) {
        if (jsx.isCallableComponent(cands[i])) next = cands[i];
      }
    }
    if (!next) throw new p.ErrorC("No root component: export default a function component");

    const nextName =
      typeof next === "function"
        ? next.displayName || next.name || ""
        : (next.displayName as string) || "";
    if (state.root !== null && (nextName === "" || state.rootName === "" || nextName !== state.rootName)) {
      timersMod.clearAllTimers();
    }
    state.root = next;
    state.rootName = nextName;
    state.codeVersion++;
  });

  entry(GUEST_ENTRY.DISPATCH, (id: string, argsJson: string, requireTrusted?: number) => {
    const entryRec = typeof id === "string" && p.hasOwn(state.v2Handlers, id) ? state.v2Handlers[id] : undefined;
    if (!entryRec || typeof entryRec.fn !== "function") return "";
    const fn = entryRec.fn;
    const sourceNodeId = entryRec.nodeId;
    const evName = entryRec.evName;

    state.cur = null;
    state.dirty = false;
    const args = p.jsonParse(argsJson) as any[];
    let explicitUntrusted = false;
    let stoppedProp = 0;
    let preventedDef = 0;
    const eventControl = {
      onStopPropagation: () => {
        stoppedProp = 1;
      },
      onPreventDefault: () => {
        preventedDef = 1;
      },
    };
    for (let i = 0; i < args.length; i++) {
      const rawArg = args[i];
      if (rawArg && typeof rawArg === "object" && p.hasOwn(rawArg, "$event") && rawArg.$event && typeof rawArg.$event === "object") {
        if (requireTrusted === 1 && p.hasOwn(rawArg.$event, "isTrusted") && rawArg.$event.isTrusted === false) {
          explicitUntrusted = true;
        }
        args[i] = events.makeEvent(rawArg.$event, eventControl);
      }
    }

    const isPrivileged = events.isPrivilegedEventName(evName) && !explicitUntrusted;
    state.origin = isPrivileged ? "event" : "ui_passive";
    state.activeSourceNodeId = sourceNodeId;
    try {
      p.rApply(fn, undefined, args);
    } finally {
      state.origin = "none";
      state.activeSourceNodeId = null;
      if (typeof bridge.endEvent === "function") bridge.endEvent(stoppedProp, preventedDef);
    }
    return state.dirty ? helpers.safeJsonStringify(renderer.renderTree()) : "";
  });

  // ---- frozen host API ------------------------------------------------------
  function failedInvoke(error: string): Promise<any> {
    return new p.PromiseC((resolve) => resolve(p.freeze({ ok: false, error })));
  }

  const hostApi = p.freeze({
    /** Current host data (deep-frozen JSON or `null`); read during render for live values. */
    get data(): any {
      return state.hostData;
    },
    chat: p.freeze({
      draft: (text: any): void => {
        if (state.origin !== "event") {
          denied("host.chat.draft", text);
          return;
        }
        if (typeof text !== "string") throw new p.ErrorC("host.chat.draft(text): text must be a string");
        if (text.length > GUEST_LIMITS.CHAT_TEXT_MAX) {
          throw new p.ErrorC("host.chat.draft: text exceeds " + GUEST_LIMITS.CHAT_TEXT_MAX + " characters");
        }
        if (typeof bridge.chatDraft === "function") bridge.chatDraft(text);
      },
    }),
    openLink: (url: any): void => {
      if (state.origin !== "event") {
        denied("host.openLink", url);
        return;
      }
      if (typeof url !== "string") throw new p.ErrorC("host.openLink(url): url must be a string");
      if (typeof bridge.openLink === "function") bridge.openLink(url);
    },
    // Resolves to `{ ok: true, value }` with the host handler's (JSON) result, or `{ ok: false, error }`
    // when denied, rate limited, undeclared, or the host handler fails. Fire-and-forget callers may
    // ignore the returned promise.
    invoke: (action: any, params?: any): Promise<any> => {
      if (state.origin !== "event") {
        denied("host.invoke", typeof action === "string" ? action : "action");
        return failedInvoke("host.invoke is only allowed inside user event handlers");
      }
      if (typeof action !== "string" || action.length === 0 || action.length > 128) {
        throw new p.ErrorC("host.invoke(action, params): action must be a non-empty string");
      }
      const serialized = params === undefined ? "{}" : helpers.safeJsonStringify(params);
      if (serialized.length > MAX_SNAPSHOT_BYTES) {
        throw new p.ErrorC("host.invoke: params exceed " + MAX_SNAPSHOT_BYTES + " characters");
      }
      if (typeof bridge.invoke !== "function") return failedInvoke("host.invoke is not available");
      if (state.pendingInvokeCount >= GUEST_LIMITS.MAX_PENDING_INVOKES) {
        return failedInvoke("Too many host actions awaiting a result");
      }
      const res = bridge.invoke(action, serialized);
      if (typeof res !== "number" || !(res > 0)) {
        return failedInvoke(typeof res === "string" && res ? res : "host.invoke(\"" + action + "\") was rejected");
      }
      return new p.PromiseC((resolve) => {
        state.pendingInvokes[p.StringC(res)] = resolve;
        state.pendingInvokeCount++;
      });
    },
  });
  p.defineProp(G, "host", {
    value: hostApi,
    writable: false,
    configurable: false,
    enumerable: true,
  });

  // ---- locked agent globals -------------------------------------------------
  function fmt(args: IArguments): string {
    const parts: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (typeof a === "string") p.arrPush(parts, a);
      else {
        try {
          p.arrPush(parts, helpers.safeJsonStringify(a));
        } catch {
          p.arrPush(parts, p.StringC(a));
        }
      }
    }
    return p.strSlice(p.arrJoin(parts, " "), 0, 2000);
  }
  function logger(level: string): () => void {
    return function (this: unknown) {
      bridge.log(level, fmt(arguments));
    };
  }
  const consoleApi = p.freeze({
    log: logger("log"),
    info: logger("log"),
    warn: logger("warn"),
    error: logger("error"),
    debug: logger("log"),
  });

  const lockGlobal = (name: string, value: any) => {
    p.defineProp(G, name, {
      value,
      writable: false,
      configurable: false,
      enumerable: true,
    });
  };

  lockGlobal("setTimeout", timersMod.setTimeoutGuest);
  lockGlobal("setInterval", timersMod.setIntervalGuest);
  lockGlobal("requestAnimationFrame", timersMod.rafGuest);
  lockGlobal("clearTimeout", timersMod.clearTimer);
  lockGlobal("clearInterval", timersMod.clearTimer);
  lockGlobal("cancelAnimationFrame", timersMod.clearTimer);
  lockGlobal("performance", timersMod.perfApi);
  lockGlobal("console", consoleApi);
  lockGlobal("h", jsx.h);
  lockGlobal("__h", jsx.h);
  lockGlobal("__F", jsx.FRAGMENT);
  lockGlobal("Fragment", jsx.FRAGMENT);
  lockGlobal("StrictMode", jsx.FRAGMENT);
  lockGlobal("ErrorBoundary", jsx.ERROR_BOUNDARY);
  lockGlobal("forwardRef", jsx.forwardRef);
  lockGlobal("memo", jsx.memo);
  lockGlobal("createContext", jsx.createContext);
  lockGlobal("cloneElement", jsx.cloneElement);
  lockGlobal("isValidElement", jsx.isValidElement);
  lockGlobal("Children", jsx.Children);
  lockGlobal("React", reactNamespace);
  for (let i = 0; i < hookNames.length; i++) {
    const hn = hookNames[i]!;
    lockGlobal(hn, hooks[hn]);
  }

  if (doLockdown) {
    applyGuestLockdown(G, p, bridge);
  }
}
