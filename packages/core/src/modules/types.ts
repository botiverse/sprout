import type { Diagnostic } from "../types.js";

export interface ParsedPackageSpecifier {
  readonly raw: string;
  /** Package name including scope if scoped (e.g. `"dayjs"`, `"@tanstack/table-core"`). */
  readonly packageName: string;
  /** Explicit version range/pin if present in specifier (e.g. `"1.11.13"`), else undefined. */
  readonly version?: string;
  /** Subpath without leading slash (e.g. `"plugin/utc"`), else undefined. */
  readonly subpath?: string;
}

export interface ModuleProvider {
  readonly name: string;
  /** Allowed URL origins (`https://...`) this provider may fetch from. */
  readonly allowedOrigins: readonly string[];
  /** Builds a fetchable ESM/CJS bundle URL for a parsed package specifier. */
  resolveUrl(pkg: string, version: string, subpath?: string): string;
}

export interface ModulePolicy {
  /** Ordered list of module providers (e.g. `[localMirror, esmSh, jsDelivr]`). */
  readonly providers: readonly ModuleProvider[];
  /**
   * Virtual host-provided module specifiers mapped to exported component names
   * (e.g. `{ "@botiverse/raft-ui": ["Card", "Button"] }`).
   */
  readonly virtualModules?: Readonly<Record<string, readonly string[]>>;
  /**
   * Optional allowlist of bare package names, or `"pinned-only"` to allow only packages
   * present in `pinnedVersions`. Omit to permit any non-blocked package from configured providers.
   */
  readonly allowedPackages?: readonly string[] | "pinned-only";
  /** Additional blocked packages merged with `DEFAULT_DOM_ONLY_PACKAGES`. */
  readonly blockedPackages?: readonly string[];
  /** Default pinned versions used when an import omits an explicit `@version` suffix. */
  readonly pinnedVersions?: Readonly<Record<string, string>>;
  /** Optional Subresource Integrity digests keyed by canonical specifier or package name (`sha256-...`). */
  readonly sriDigests?: Readonly<Record<string, string>>;
  /** When true, refuse any non-virtual module without a verified SRI digest. */
  readonly requireSri?: boolean;
  /** Max UTF-8 bytes per single module (default `512_000`). */
  readonly maxModuleBytes?: number;
  /** Max cumulative UTF-8 bytes across all loaded modules for one card (default `2_097_152`). */
  readonly maxTotalBytes?: number;
  /** Max distinct modules loaded for one card (default `32`). */
  readonly maxModules?: number;
  /** Max cached entries inside `ModuleResolver` LRU cache (default `128`). */
  readonly maxCacheEntries?: number;
  /** Optional custom `fetch` implementation (for tests, proxies, or authenticated mirrors). */
  readonly fetchImpl?: typeof fetch;
  /** Host-registered visualization/rich components suggested when a DOM/Canvas lib is blocked. */
  readonly hostComponentNames?: readonly string[];
}

export interface ResolvedModuleMeta {
  readonly specifier: string;
  readonly packageName: string;
  readonly version: string;
  readonly subpath?: string;
  readonly provider: string;
  readonly url?: string;
  readonly bytes: number;
  readonly sri?: string;
  readonly virtual?: boolean;
}

export interface PrefetchResult {
  readonly modules: Readonly<Record<string, string>>;
  readonly metadata: Readonly<Record<string, ResolvedModuleMeta>>;
  readonly diagnostics: readonly Diagnostic[];
}

export interface DomApiErrorClassification {
  readonly globalName: string;
  readonly moduleName?: string;
  readonly suggestedComponents: readonly string[];
  readonly diagnostic: Diagnostic;
}

/** Well-known browser DOM / Canvas / WebGL libraries that cannot execute inside QuickJS. */
export const DEFAULT_DOM_ONLY_PACKAGES: ReadonlySet<string> = new Set([
  "three",
  "leaflet",
  "mapbox-gl",
  "maplibre-gl",
  "chart.js",
  "echarts",
  "pixi.js",
  "konva",
  "react-konva",
  "fabric",
  "p5",
  "cytoscape",
  "monaco-editor",
  "xterm",
  "@xterm/xterm",
  "ace-builds",
  "jquery",
  "gsap",
  "mermaid",
  "d3-selection",
  "d3-transition",
  "d3-zoom",
  "d3-drag",
]);

/** Browser-only globals that signal a package requires a real DOM/Canvas/WebGL host. */
export const BROWSER_ONLY_GLOBALS: ReadonlySet<string> = new Set([
  "window",
  "document",
  "HTMLElement",
  "SVGElement",
  "Element",
  "Node",
  "navigator",
  "location",
  "history",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "CanvasRenderingContext2D",
  "WebGLRenderingContext",
  "WebGL2RenderingContext",
  "OffscreenCanvas",
  "ResizeObserver",
  "IntersectionObserver",
  "MutationObserver",
  "DOMParser",
  "XMLHttpRequest",
  "fetch",
  "WebSocket",
  "Worker",
  "AudioContext",
  "webkitAudioContext",
  "matchMedia",
  "getComputedStyle",
]);

const BUILTIN_VIRTUAL_SPECIFIERS: ReadonlySet<string> = new Set([
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "@sprout/host",
]);


export const BUILTIN_VIRTUAL_SPECIFIER_SET = BUILTIN_VIRTUAL_SPECIFIERS;

export function suggestHostComponentsForPackage(
  pkgName: string,
  hostComponentNames: readonly string[] | undefined,
): string[] {
  if (!hostComponentNames || hostComponentNames.length === 0) return [];
  const lower = pkgName.toLowerCase();
  const hints: string[] = [];
  const wantMap = lower.includes("leaflet") || lower.includes("map");
  const wantChart =
    lower.includes("chart") || lower.includes("echarts") || lower.includes("d3") || lower.includes("cytoscape");
  const wantCanvas =
    lower.includes("canvas") ||
    lower.includes("konva") ||
    lower.includes("fabric") ||
    lower.includes("pixi") ||
    lower === "p5";
  const wantDiagram = lower.includes("mermaid");
  for (const name of hostComponentNames) {
    const ln = name.toLowerCase();
    if (
      (wantMap && ln.includes("map")) ||
      (wantChart && (ln.includes("chart") || ln.includes("graph") || ln.includes("plot"))) ||
      (wantCanvas && ln.includes("canvas")) ||
      (wantDiagram && (ln.includes("mermaid") || ln.includes("diagram")))
    ) {
      hints.push(name);
    }
  }
  return hints;
}


// ---- DOM/Canvas/WebGL Runtime Error Classifier -----------------------------

const REF_ERR_GLOBAL_RE =
  /ReferenceError:\s*['"]?([A-Za-z_$][A-Za-z0-9_$]*)['"]?\s+is not defined/i;
const STACK_MODULE_RE = /module:([^\s:)]+)/;

/**
 * Inspects a QuickJS runtime error message & stack trace to determine whether guest or
 * imported package code attempted to touch a browser-only DOM/Canvas/WebGL global.
 */
export function classifyDomApiError(
  message: string,
  stack?: string,
  hostComponentNames?: readonly string[],
): DomApiErrorClassification | null {
  const m = REF_ERR_GLOBAL_RE.exec(message);
  if (!m) return null;
  const globalName = m[1]!;
  if (!BROWSER_ONLY_GLOBALS.has(globalName)) return null;

  const modMatch = stack ? STACK_MODULE_RE.exec(stack) : null;
  const moduleName = modMatch?.[1];
  const suggestedComponents = moduleName
    ? suggestHostComponentsForPackage(moduleName, hostComponentNames)
    : (hostComponentNames ?? []).filter((c) => /chart|map|graph|plot|diagram|mermaid|canvas/i.test(c));

  const where = moduleName ? ` in imported module "${moduleName}"` : "";
  const hint =
    suggestedComponents.length > 0
      ? ` Prefer registered host component(s): ${suggestedComponents.map((c) => `<${c}>`).join(", ")}.`
      : " Inline Sprout runs in headless QuickJS (no browser DOM/Canvas/WebGL); render with JSX/SVG/CSS or a host-registered component.";

  return {
    globalName,
    ...(moduleName ? { moduleName } : {}),
    suggestedComponents,
    diagnostic: {
      code: "DOM_API_UNSUPPORTED",
      message: `Browser-only global "${globalName}" is not available${where}.${hint}`,
    },
  };
}
