/**
 * Guest module registry (`require()`): virtual `react` / `react/jsx-runtime` /
 * `@sprout/host`, host-registered virtual component modules, and preloaded CDN/mirror CJS modules.
 */

/* oxlint-disable typescript/no-explicit-any -- Guest runtime bridges untrusted dynamic JS values inside QuickJS. */
import type { GuestJsxPrimitives } from "./jsx.js";
import type { GuestPrimordials, GuestState } from "./types.js";

export interface GuestModuleLoader {
  setImportsEnabled: (enabled: boolean) => void;
  registerModules: (json: string) => void;
  registerVirtualModules: (json: string) => void;
  requireGuest: (spec: string) => any;
}

export function createGuestModuleLoader(
  p: GuestPrimordials,
  state: GuestState,
  jsx: GuestJsxPrimitives,
  reactNamespace: Record<string, any>,
): GuestModuleLoader {
  let importsEnabled = false;
  const moduleSources = new p.MapC<string, string>();
  const moduleCache = new p.MapC<string, any>();
  const virtualComponentModules = new p.MapC<string, Record<string, any>>();

  function normalizeModuleNamespace(modExports: any): any {
    if (modExports == null || (typeof modExports !== "object" && typeof modExports !== "function")) {
      return p.freeze({ __esModule: true, default: modExports });
    }
    if (p.hasOwn(modExports, "__esModule") && modExports.__esModule) {
      return modExports;
    }
    if (typeof modExports === "object" && p.hasOwn(modExports, "default")) {
      return modExports;
    }
    const ns = p.createNullObj();
    ns.__esModule = true;
    ns.default = modExports;
    const ks = p.ownKeys(modExports);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      if (k !== "default" && k !== "__esModule") ns[k] = modExports[k];
    }
    return p.freeze(ns);
  }

  function makeReactModule(): any {
    const ns = p.createNullObj();
    ns.__esModule = true;
    ns.default = reactNamespace;
    const ks = p.ownKeys(reactNamespace);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      ns[k] = reactNamespace[k];
    }
    return p.freeze(ns);
  }

  const jsxRuntimeModule = p.freeze({
    __esModule: true,
    jsx: jsx.jsxFactory,
    jsxs: jsx.jsxFactory,
    jsxDEV: jsx.jsxFactory,
    Fragment: jsx.FRAGMENT,
  });

  function requireGuest(spec: string): any {
    if (typeof spec !== "string" || spec.length === 0) {
      throw new p.ErrorC("Invalid module specifier");
    }
    if (!importsEnabled) {
      throw new p.ErrorC(
        'import is not supported in Sprout UI code (tried to import "' +
          spec +
          '"). React hooks and registered components are globals.',
      );
    }
    if (spec === "react") {
      let cached = p.mapGet(moduleCache, "react");
      if (!cached) {
        cached = makeReactModule();
        p.mapSet(moduleCache, "react", cached);
      }
      return cached;
    }
    if (spec === "react/jsx-runtime" || spec === "react/jsx-dev-runtime") {
      return jsxRuntimeModule;
    }
    if (spec === "@sprout/host") {
      const out = p.createNullObj();
      out.__esModule = true;
      const ks = p.ownKeys(state.registeredHostComponents);
      for (let i = 0; i < ks.length; i++) out[ks[i]!] = state.registeredHostComponents[ks[i]!];
      out.default = p.freeze(out);
      return out;
    }
    const vMod = p.mapGet(virtualComponentModules, spec);
    if (vMod) return vMod;

    const cached = p.mapGet(moduleCache, spec);
    if (cached !== undefined) return cached;

    const src = p.mapGet(moduleSources, spec);
    if (src === undefined) {
      throw new p.ErrorC(
        'import is not supported in Sprout UI code (tried to import "' +
          spec +
          '"). React hooks and registered components are globals.',
      );
    }

    const modExports: Record<string, any> = {};
    const modObj = { exports: modExports };
    p.mapSet(moduleCache, spec, modExports);
    try {
      const loader = new p.FunctionC(
        "exports",
        "module",
        "require",
        '"use strict";\n' + src + "\n//# sourceURL=module:" + spec,
      );
      loader(modExports, modObj, requireGuest);
    } catch (err) {
      p.mapDelete(moduleCache, spec);
      throw err;
    }
    const resolved = normalizeModuleNamespace(modObj.exports);
    p.mapSet(moduleCache, spec, resolved);
    return resolved;
  }

  function registerModules(json: string): void {
    importsEnabled = true;
    const map = p.jsonParse(json) as Record<string, string>;
    if (!map || typeof map !== "object") return;
    const ks = p.ownKeys(map);
    for (let i = 0; i < ks.length; i++) {
      const k = ks[i]!;
      const src = map[k];
      if (typeof src === "string") {
        p.mapSet(moduleSources, k, src);
        p.mapDelete(moduleCache, k);
      }
    }
  }

  function registerVirtualModules(json: string): void {
    importsEnabled = true;
    const map = p.jsonParse(json) as Record<string, string[]>;
    if (!map || typeof map !== "object") return;
    const ks = p.ownKeys(map);
    for (let i = 0; i < ks.length; i++) {
      const spec = ks[i]!;
      const names = map[spec];
      if (!p.isArray(names)) continue;
      const ns = p.createNullObj();
      ns.__esModule = true;
      for (let j = 0; j < names.length; j++) {
        const compName = names[j]!;
        if (typeof compName === "string") {
          const marker = p.hasOwn(state.registeredHostComponents, compName)
            ? state.registeredHostComponents[compName]
            : p.freeze({ $host: compName });
          ns[compName] = marker;
        }
      }
      ns.default = p.freeze(ns);
      p.mapSet(virtualComponentModules, spec, ns);
      p.mapDelete(moduleCache, spec);
    }
  }

  return {
    setImportsEnabled(enabled: boolean) {
      importsEnabled = enabled;
    },
    registerModules,
    registerVirtualModules,
    requireGuest,
  };
}
