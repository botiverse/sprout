/**
 * Primordial capture, host bridge extraction, reserved JS global lookup,
 * safe getter-free serialization/error inspection, and FNV-1a hashing.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import { MAX_JSON_PROP_DEPTH, MAX_JSON_PROP_NODES } from "@sprout-build/protocol";
import { HOST_BRIDGE_GLOBAL } from "../constants.js";
import type {
  GuestCoreHelpers,
  GuestGlobal,
  GuestPrimordials,
  HostBridge,
} from "./types.js";

const RESERVED_GLOBAL_NAMES = [
  "Object", "Function", "Array", "String", "Number", "Boolean", "Symbol", "BigInt",
  "Math", "Date", "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
  "ReferenceError", "URIError", "EvalError", "JSON", "Promise", "Proxy", "Reflect",
  "Map", "Set", "WeakMap", "WeakSet", "ArrayBuffer", "SharedArrayBuffer", "DataView",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array",
  "Intl", "URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController",
  "React", "Fragment", "ErrorBoundary",
] as const;

export function capturePrimordials(): GuestPrimordials {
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
  const PromiseC = Promise;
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

  return {
    rApply, rConstruct, defineProp, getOwnDesc, getProtoOf, freeze, objectIs, createObj,
    ownKeys, hasOwn, createNullObj, jsonParse, jsonStringify, isArray,
    arrPush, arrPop, arrJoin, arrSlice, StringC, NumberC, isFiniteNum,
    ErrorC, RangeErrorC, TypeErrorC, FunctionC, MapC, PromiseC,
    mapGet, mapSet, mapDelete, mapClear, mapForEach, mapSize, mapFirstKey,
    reTest, strSlice, strCode, strLower, strStartsWith,
  };
}

export function extractHostBridge(G: GuestGlobal, p: GuestPrimordials): HostBridge {
  const pull = <T>(key: string): T => {
    const val = G[key] as T;
    delete G[key];
    return val;
  };

  const log = pull<GuestGlobal["__log"]>(HOST_BRIDGE_GLOBAL.LOG);
  const now = pull<GuestGlobal["__now"]>(HOST_BRIDGE_GLOBAL.NOW);
  const enter = pull<GuestGlobal["__enter"]>(HOST_BRIDGE_GLOBAL.ENTER);
  const registerEntry = pull<GuestGlobal["__registerEntry"]>(HOST_BRIDGE_GLOBAL.REGISTER_ENTRY);
  const denied = pull<GuestGlobal["__denied"]>(HOST_BRIDGE_GLOBAL.DENIED);
  const chatDraft = pull<GuestGlobal["__chatDraft"]>(HOST_BRIDGE_GLOBAL.CHAT_DRAFT);
  const openLink = pull<GuestGlobal["__openLink"]>(HOST_BRIDGE_GLOBAL.OPEN_LINK);
  const invoke = pull<GuestGlobal["__hostInvoke"]>(HOST_BRIDGE_GLOBAL.HOST_INVOKE);
  const endEvent = pull<GuestGlobal["__endEvent"]>(HOST_BRIDGE_GLOBAL.END_EVENT);
  const sharedOp = pull<GuestGlobal["__sharedOp"]>(HOST_BRIDGE_GLOBAL.SHARED_OP);
  const rawMemLimit = pull<GuestGlobal["__memoryLimit"]>(HOST_BRIDGE_GLOBAL.MEMORY_LIMIT);

  if (typeof log !== "function" || typeof now !== "function" || typeof enter !== "function") {
    throw new p.ErrorC("sprout guest runtime: __log, __now, and __enter are required");
  }

  const memoryLimitBytes =
    typeof rawMemLimit === "number" && p.isFiniteNum(rawMemLimit) && rawMemLimit >= 1024 * 1024
      ? rawMemLimit
      : 32 * 1024 * 1024;
  const maxSingleBufferBytes = Math.min(4 * 1024 * 1024, Math.floor(memoryLimitBytes / 2));
  const maxInvocationAllocBytes = Math.min(16 * 1024 * 1024, Math.floor(memoryLimitBytes / 2));
  let trackedAllocBytes = 0;

  return {
    log,
    now,
    enter,
    registerEntry,
    denied,
    chatDraft,
    openLink,
    invoke,
    endEvent,
    sharedOp,
    maxNativeArrayOpLen: 200_000,
    maxNativeStringOpLen: 4_194_304,
    chargeAlloc(bytes: number): void {
      if (!p.isFiniteNum(bytes) || bytes < 0) return;
      if (bytes > maxSingleBufferBytes) {
        throw new p.RangeErrorC("Memory limit exceeded: single allocation too large");
      }
      trackedAllocBytes += bytes;
      if (trackedAllocBytes > maxInvocationAllocBytes) {
        throw new p.RangeErrorC("Memory limit exceeded");
      }
    },
    resetAlloc(): void {
      trackedAllocBytes = 0;
    },
  };
}

export function createReservedGlobals(
  G: GuestGlobal,
  p: GuestPrimordials,
): {
  reservedGlobals: Record<string, true>;
  reservedCtorToName: Map<any, string>;
} {
  const reservedGlobals: Record<string, true> = p.createNullObj();
  const reservedCtorToName = new p.MapC<any, string>();
  for (let i = 0; i < RESERVED_GLOBAL_NAMES.length; i++) {
    const rName = RESERVED_GLOBAL_NAMES[i]!;
    reservedGlobals[rName] = true;
    const rVal = G[rName];
    if (typeof rVal === "function") {
      p.mapSet(reservedCtorToName, rVal, rName);
    }
  }
  return { reservedGlobals, reservedCtorToName };
}

export function createCoreHelpers(p: GuestPrimordials): GuestCoreHelpers {
  function safeJsonStringify(val: any, depth = 0): string {
    if (val === null || val === undefined) return "null";
    const t = typeof val;
    if (t === "string") return p.jsonStringify(val);
    if (t === "boolean") return val ? "true" : "false";
    if (t === "number") return p.isFiniteNum(val) ? p.StringC(val) : "null";
    if (depth > 128) throw new p.ErrorC("Guest reply serialization depth exceeded");
    if (p.isArray(val)) {
      const parts: string[] = [];
      for (let i = 0; i < val.length; i++) {
        p.arrPush(parts, safeJsonStringify(val[i], depth + 1));
      }
      return "[" + p.arrJoin(parts, ",") + "]";
    }
    if (t === "object") {
      const ks = p.ownKeys(val);
      const parts: string[] = [];
      for (let i = 0; i < ks.length; i++) {
        const k = ks[i]!;
        const v = val[k];
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        p.arrPush(parts, p.jsonStringify(k) + ":" + safeJsonStringify(v, depth + 1));
      }
      return "{" + p.arrJoin(parts, ",") + "}";
    }
    return "null";
  }

  function cloneSafe(val: any): any {
    if (val === null || val === undefined || typeof val !== "object") return val;
    try {
      return p.jsonParse(safeJsonStringify(val));
    } catch {
      return p.isArray(val) ? [] : {};
    }
  }

  function cloneBoundedJsonValue(val: any, depth: number, budget: { count: number }): any {
    if (depth > MAX_JSON_PROP_DEPTH) return undefined;
    if (++budget.count > MAX_JSON_PROP_NODES) return undefined;
    if (val === null) return null;
    const t = typeof val;
    if (t === "string") return val.length <= 4096 ? val : undefined;
    if (t === "boolean") return val;
    if (t === "number") return p.isFiniteNum(val) ? val : undefined;
    if (t !== "object") return undefined;
    if (p.hasOwn(val, "$el") && val.$el === true) return undefined;
    if (p.hasOwn(val, "$evt") && val.$evt === true) return p.StringC(val);
    if (p.isArray(val)) {
      if (val.length > 256) return undefined;
      const out: any[] = [];
      for (let i = 0; i < val.length; i++) {
        const item = cloneBoundedJsonValue(val[i], depth + 1, budget);
        if (item === undefined) return undefined;
        p.arrPush(out, item);
      }
      return out;
    }
    const proto = p.getProtoOf(val);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const ks = p.ownKeys(val);
    if (ks.length > 256) return undefined;
    const out = p.createNullObj();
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

  const HEX = "0123456789abcdef";
  function toHex8(n: number): string {
    let out = "";
    for (let shift = 28; shift >= 0; shift -= 4) {
      out += p.strSlice(HEX, (n >>> shift) & 0xf, ((n >>> shift) & 0xf) + 1);
    }
    return out;
  }

  function fnvHex(input: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < input.length; i++) {
      const c = p.strCode(input, i);
      h1 ^= c;
      h1 = (h1 + (h1 << 1) + (h1 << 4) + (h1 << 7) + (h1 << 8) + (h1 << 24)) >>> 0;
      h2 ^= (c + i) & 0xffff;
      h2 = (h2 + (h2 << 1) + (h2 << 4) + (h2 << 7) + (h2 << 8) + (h2 << 24)) >>> 0;
    }
    return toHex8(h1) + toHex8(h2);
  }

  function readSafeStringDataProp(obj: any, prop: string, maxLen: number): string | undefined {
    let curObj: any = obj;
    for (let hop = 0; hop < 4 && curObj != null; hop++) {
      const desc = p.getOwnDesc(curObj, prop);
      if (desc) {
        if ("value" in desc && typeof desc.value === "string") {
          return p.strSlice(desc.value, 0, maxLen);
        }
        return undefined;
      }
      curObj = p.getProtoOf(curObj);
    }
    return undefined;
  }

  function describeError(err: any): string {
    const out = p.createNullObj();
    if (err === null || err === undefined) {
      out.message = p.StringC(err);
      return safeJsonStringify(out);
    }
    const t = typeof err;
    if (t === "string") {
      out.message = p.strSlice(err, 0, 2048);
      return safeJsonStringify(out);
    }
    if (t === "number" || t === "boolean") {
      out.message = p.StringC(err);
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
        const ks = p.ownKeys(err);
        const parts: string[] = [];
        const maxKeys = ks.length < 8 ? ks.length : 8;
        for (let i = 0; i < maxKeys; i++) {
          const k = ks[i]!;
          const d = p.getOwnDesc(err, k);
          if (!d || !("value" in d)) {
            p.arrPush(parts, p.jsonStringify(k) + ":<getter>");
          } else {
            const v = d.value;
            const vt = typeof v;
            if (vt === "string") p.arrPush(parts, p.jsonStringify(k) + ":" + p.jsonStringify(p.strSlice(v, 0, 128)));
            else if (vt === "number" || vt === "boolean" || v === null) p.arrPush(parts, p.jsonStringify(k) + ":" + p.StringC(v));
            else p.arrPush(parts, p.jsonStringify(k) + ":<" + vt + ">");
          }
        }
        out.message = "Error: {" + p.arrJoin(parts, ",") + (ks.length > maxKeys ? ",..." : "") + "}";
      }
      if (stack !== undefined) out.stack = stack;
      return safeJsonStringify(out);
    }
    out.message = "Error: <" + t + ">";
    return safeJsonStringify(out);
  }

  return {
    safeJsonStringify,
    cloneSafe,
    cloneBoundedJsonValue,
    fnvHex,
    describeError,
  };
}
