/**
 * Micro-React JSX element factories (`h`, `jsxFactory`, `cloneElement`,
 * `isValidElement`, `Children`, `forwardRef`, `memo`, `createContext`).
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import { MAX_VNODE_DEPTH } from "@sprout-build/protocol";
import type {
  ContextObj,
  GuestPrimordials,
  GuestState,
  VElementObj,
} from "./types.js";

export interface GuestJsxPrimitives {
  FRAGMENT: { readonly $frag: true };
  ERROR_BOUNDARY: { readonly $errBoundary: true };
  h: (type: any, props: Record<string, any> | null, ...rest: any[]) => VElementObj;
  jsxFactory: (type: any, props: Record<string, any> | null, key?: any) => VElementObj;
  isValidElement: (val: any) => boolean;
  cloneElement: (el: any, extraProps?: Record<string, any> | null, ...rest: any[]) => any;
  Children: Readonly<{
    toArray: (children: any) => any[];
    map: (children: any, fn: (child: any, idx: number) => any) => any[] | null | undefined;
    forEach: (children: any, fn: (child: any, idx: number) => void) => void;
    count: (children: any) => number;
    only: (children: any) => any;
  }>;
  forwardRef: (render: (props: any, ref: any) => any) => Record<string, any>;
  memo: (type: any, compare?: (prev: any, next: any) => boolean) => Record<string, any>;
  createContext: <T>(defaultValue: T) => ContextObj<T>;
  isCallableComponent: (type: any) => boolean;
}

export function createJsxPrimitives(
  p: GuestPrimordials,
  state: GuestState,
  reservedCtorToName: Map<any, string>,
): GuestJsxPrimitives {
  const FRAGMENT = p.freeze({ $frag: true as const });
  const ERROR_BOUNDARY = p.freeze({ $errBoundary: true as const });

  function resolveElementType(type: any): any {
    if (typeof type === "function") {
      const reservedName = p.mapGet(reservedCtorToName, type);
      if (reservedName !== undefined) {
        if (p.hasOwn(state.registeredHostComponents, reservedName)) {
          return state.registeredHostComponents[reservedName];
        }
        return p.freeze({ $host: reservedName });
      }
    }
    return type;
  }

  function h(type: any, props: Record<string, any> | null): VElementObj {
    const children: any[] = [];
    for (let i = 2; i < arguments.length; i++) {
      p.arrPush(children, arguments[i]);
    }
    const pr = props && typeof props === "object" ? props : {};
    if (children.length === 0 && p.hasOwn(pr, "children") && pr.children !== undefined) {
      p.arrPush(children, pr.children);
    }
    const keyVal = p.hasOwn(pr, "key") && pr.key != null ? p.StringC(pr.key) : null;
    return {
      $el: true,
      type: resolveElementType(type),
      props: pr,
      key: keyVal,
      children,
    };
  }

  function jsxFactory(type: any, props: Record<string, any> | null, key?: any): VElementObj {
    const pr = props && typeof props === "object" ? props : {};
    const children: any[] = [];
    if (p.hasOwn(pr, "children") && pr.children !== undefined) {
      p.arrPush(children, pr.children);
    }
    const resolvedKey =
      key !== undefined && key !== null
        ? p.StringC(key)
        : p.hasOwn(pr, "key") && pr.key != null
          ? p.StringC(pr.key)
          : null;
    return {
      $el: true,
      type: resolveElementType(type),
      props: pr,
      key: resolvedKey,
      children,
    };
  }

  function isValidElement(val: any): boolean {
    return val != null && typeof val === "object" && p.hasOwn(val, "$el") && val.$el === true;
  }

  function cloneElement(el: any, extraProps?: Record<string, any> | null): any {
    if (!isValidElement(el)) return el;
    const merged: Record<string, any> = {};
    const oldKs = p.ownKeys(el.props);
    for (let i = 0; i < oldKs.length; i++) {
      const k = oldKs[i]!;
      merged[k] = el.props[k];
    }
    let nextKey = el.key;
    if (extraProps && typeof extraProps === "object") {
      const newKs = p.ownKeys(extraProps);
      for (let i = 0; i < newKs.length; i++) {
        const k = newKs[i]!;
        if (k === "key") {
          nextKey = extraProps.key != null ? p.StringC(extraProps.key) : null;
        } else {
          merged[k] = extraProps[k];
        }
      }
    }
    let nextChildren = el.children;
    if (arguments.length > 2) {
      nextChildren = [];
      for (let i = 2; i < arguments.length; i++) p.arrPush(nextChildren, arguments[i]);
    } else if (extraProps && p.hasOwn(extraProps, "children") && extraProps.children !== undefined) {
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
    if (input == null || typeof input === "boolean" || depth > MAX_VNODE_DEPTH) return;
    if (p.isArray(input)) {
      for (let i = 0; i < input.length; i++) flattenChildren(input[i], out, depth + 1);
      return;
    }
    p.arrPush(out, input);
  }

  const Children = p.freeze({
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
        if (mapped != null) p.arrPush(res, mapped);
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
        throw new p.ErrorC("React.Children.only expected to receive a single React element child.");
      }
      return children;
    },
  });

  function forwardRef(render: (props: any, ref: any) => any): Record<string, any> {
    if (typeof render !== "function") {
      throw new p.TypeErrorC("forwardRef requires a render function");
    }
    return { $fwd: true, render, displayName: render.name || "ForwardRef" };
  }

  function shallowEqualProps(
    a: Record<string, any> | null | undefined,
    b: Record<string, any> | null | undefined,
  ): boolean {
    if (p.objectIs(a, b)) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
    const ka = p.ownKeys(a);
    const kb = p.ownKeys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i]!;
      if (!p.hasOwn(b, k) || !p.objectIs(a[k], b[k])) return false;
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
    ctxObj.Provider = p.freeze({ $ctxProvider: true as const, _ctx: ctxObj });
    ctxObj.Consumer = p.freeze({ $ctxConsumer: true as const, _ctx: ctxObj });
    return ctxObj;
  }

  function isCallableComponent(type: any): boolean {
    if (typeof type === "function") return true;
    if (type && typeof type === "object") {
      if (p.hasOwn(type, "$fwd") && type.$fwd === true) return true;
      if (p.hasOwn(type, "$memo") && type.$memo === true) return true;
    }
    return false;
  }

  return {
    FRAGMENT,
    ERROR_BOUNDARY,
    h,
    jsxFactory,
    isValidElement,
    cloneElement,
    Children,
    forwardRef,
    memo,
    createContext,
    isCallableComponent,
  };
}
