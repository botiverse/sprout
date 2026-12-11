/**
 * QuickJS realm lockdown: native Array/String/TypedArray CPU & allocation guards,
 * `eval`/`Function` disablement, SES-style override-mistake mitigation, and
 * deep-freezing of built-in prototypes & intrinsic namespaces.
 */

/* oxlint-disable typescript/no-explicit-any -- Lockdown mutates and freezes dynamic JS intrinsics inside QuickJS. */
import type { GuestGlobal, GuestPrimordials, HostBridge } from "./types.js";

const TYPED_ARRAY_NAMES = [
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float32Array", "Float64Array",
] as const;

const COMMON_OVERRIDE_KEYS = ["constructor", "toString", "valueOf", "toLocaleString"] as const;

export function applyGuestLockdown(
  G: GuestGlobal,
  p: GuestPrimordials,
  bridge: HostBridge,
): void {
  const maxArrLen = bridge.maxNativeArrayOpLen;
  const maxStrLen = bridge.maxNativeStringOpLen;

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
      const l = p.NumberC(target.length);
      if (l > maxArrLen) {
        throw new p.RangeErrorC("Array." + op + " length exceeded limit (" + maxArrLen + ")");
      }
    }
  };

  Array.prototype.join = function (this: any, _sep?: string) {
    assertArrLen(this, "join");
    return p.rApply(origArrJoin, this, arguments);
  };
  if (typeof origArrFlat === "function") {
    Array.prototype.flat = function (this: any) {
      assertArrLen(this, "flat");
      return p.rApply(origArrFlat, this, arguments);
    };
  }
  Array.prototype.fill = function (this: any) {
    assertArrLen(this, "fill");
    return p.rApply(origArrFill, this, arguments);
  };
  Array.prototype.sort = function (this: any) {
    assertArrLen(this, "sort");
    return p.rApply(origArrSort, this, arguments);
  };
  Array.prototype.reverse = function (this: any) {
    assertArrLen(this, "reverse");
    return p.rApply(origArrReverse, this, arguments);
  };
  Array.prototype.splice = function (this: any) {
    assertArrLen(this, "splice");
    return p.rApply(origArrSplice, this, arguments);
  };
  Array.prototype.concat = function (this: any) {
    let total = this != null ? p.NumberC(this.length) || 0 : 0;
    for (let i = 0; i < arguments.length; i++) {
      const a = arguments[i];
      total += p.isArray(a) ? a.length : 1;
      if (total > maxArrLen) {
        throw new p.RangeErrorC("Array.concat length exceeded limit (" + maxArrLen + ")");
      }
    }
    return p.rApply(origArrConcat, this, arguments);
  };

  const origStrRepeat = String.prototype.repeat;
  const origStrPadStart = String.prototype.padStart;
  const origStrPadEnd = String.prototype.padEnd;

  String.prototype.repeat = function (this: any, count: number) {
    const s = p.StringC(this);
    const n = p.NumberC(count);
    const outLen = s.length * (p.isFiniteNum(n) && n > 0 ? Math.floor(n) : 0);
    if (outLen > maxStrLen) {
      throw new p.RangeErrorC("String.repeat output length exceeded limit");
    }
    bridge.chargeAlloc(outLen);
    return p.rApply(origStrRepeat, this, arguments);
  };
  String.prototype.padStart = function (this: any, targetLen: number) {
    const n = p.NumberC(targetLen);
    if (n > maxStrLen) {
      throw new p.RangeErrorC("String.padStart output length exceeded limit");
    }
    if (p.isFiniteNum(n) && n > 0) bridge.chargeAlloc(n);
    return p.rApply(origStrPadStart, this, arguments);
  };
  String.prototype.padEnd = function (this: any, targetLen: number) {
    const n = p.NumberC(targetLen);
    if (n > maxStrLen) {
      throw new p.RangeErrorC("String.padEnd output length exceeded limit");
    }
    if (p.isFiniteNum(n) && n > 0) bridge.chargeAlloc(n);
    return p.rApply(origStrPadEnd, this, arguments);
  };

  // Guard %TypedArray%.prototype native ops & ArrayBuffer / TypedArray cumulative allocations
  const TypedArrayProto = p.getProtoOf(Uint8Array.prototype);
  if (TypedArrayProto && typeof TypedArrayProto.sort === "function") {
    const origTaSort = TypedArrayProto.sort;
    const origTaJoin = TypedArrayProto.join;
    const origTaFill = TypedArrayProto.fill;
    const origTaReverse = TypedArrayProto.reverse;
    TypedArrayProto.sort = function (this: any) {
      assertArrLen(this, "TypedArray.sort");
      return p.rApply(origTaSort, this, arguments);
    };
    TypedArrayProto.join = function (this: any) {
      assertArrLen(this, "TypedArray.join");
      return p.rApply(origTaJoin, this, arguments);
    };
    TypedArrayProto.fill = function (this: any) {
      assertArrLen(this, "TypedArray.fill");
      return p.rApply(origTaFill, this, arguments);
    };
    TypedArrayProto.reverse = function (this: any) {
      assertArrLen(this, "TypedArray.reverse");
      return p.rApply(origTaReverse, this, arguments);
    };
  }

  const OrigArrayBuffer = G.ArrayBuffer;
  if (typeof OrigArrayBuffer === "function") {
    const GuardedArrayBuffer = new Proxy(OrigArrayBuffer, {
      construct(target, args, newTarget) {
        const byteLen = p.NumberC(args[0]);
        if (p.isFiniteNum(byteLen) && byteLen > 0) bridge.chargeAlloc(byteLen);
        return p.rConstruct(target, args, newTarget);
      },
    });
    p.defineProp(G, "ArrayBuffer", {
      value: GuardedArrayBuffer,
      writable: false,
      configurable: false,
      enumerable: false,
    });
  }

  for (let i = 0; i < TYPED_ARRAY_NAMES.length; i++) {
    const tn = TYPED_ARRAY_NAMES[i]!;
    const OrigTA = G[tn];
    if (typeof OrigTA !== "function") continue;
    const bpe = OrigTA.BYTES_PER_ELEMENT || 1;
    const GuardedTA = new Proxy(OrigTA, {
      construct(target, args, newTarget) {
        const first = args[0];
        if (typeof first === "number") {
          bridge.chargeAlloc(first * bpe);
        } else if (
          first &&
          typeof first === "object" &&
          !(first instanceof OrigArrayBuffer) &&
          typeof first.length === "number"
        ) {
          bridge.chargeAlloc(first.length * bpe);
        }
        return p.rConstruct(target, args, newTarget);
      },
    });
    p.defineProp(G, tn, { value: GuardedTA, writable: false, configurable: false, enumerable: false });
  }

  // 2. Lock down `eval` and `Function` constructors
  const blockedDynamicCode = function blockedDynamicCode(): never {
    throw new p.ErrorC("Dynamic code evaluation (eval / Function) is disabled in Sprout sandbox");
  };
  p.freeze(blockedDynamicCode);
  try {
    p.defineProp(G, "eval", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
    p.defineProp(G, "Function", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
    p.defineProp(p.FunctionC.prototype, "constructor", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
    const asyncProto = p.getProtoOf(async function () {});
    if (asyncProto && asyncProto !== p.FunctionC.prototype) {
      p.defineProp(asyncProto, "constructor", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
    }
    const genProto = p.getProtoOf(function* () {});
    if (genProto && genProto !== p.FunctionC.prototype) {
      p.defineProp(genProto, "constructor", { value: blockedDynamicCode, writable: false, configurable: false, enumerable: false });
    }
  } catch {
    // Ignore if environment already locked these properties.
  }

  // 3. SES-style override-mistake mitigation before deep-freezing built-in prototypes.
  // Note: `Function.prototype.constructor` is NEVER included here; it remains locked to `blockedDynamicCode`.
  const enablePrototypeOverrides = (proto: any, keys: readonly string[]) => {
    if (!proto || (typeof proto !== "object" && typeof proto !== "function")) return;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      let desc: PropertyDescriptor | undefined;
      try {
        desc = p.getOwnDesc(proto, key);
      } catch {
        continue;
      }
      if (!desc || !desc.configurable || !("value" in desc)) continue;
      const origValue = desc.value;
      const origEnumerable = !!desc.enumerable;
      try {
        p.defineProp(proto, key, {
          enumerable: origEnumerable,
          configurable: false,
          get() {
            return origValue;
          },
          set(nextVal: any) {
            if (this === proto) {
              throw new p.TypeErrorC(`Cannot assign to read only property '${key}' of built-in prototype`);
            }
            if (this == null || (typeof this !== "object" && typeof this !== "function")) {
              throw new p.TypeErrorC(`Cannot create property '${key}' on primitive`);
            }
            p.defineProp(this, key, {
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

  enablePrototypeOverrides(Object.prototype, COMMON_OVERRIDE_KEYS);
  enablePrototypeOverrides(p.FunctionC.prototype, ["toString"]);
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
    p.FunctionC, p.FunctionC.prototype,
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
        p.freeze(target);
      } catch {
        // Ignore non-freezable exotic intrinsics.
      }
    }
  }
}
