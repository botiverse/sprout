/**
 * Host-configurable Multi-CDN & Local Mirror module resolution for Sprout V2,
 * plus browser DOM/Canvas/WebGL runtime error classification (`DOM_API_UNSUPPORTED`).
 *
 * Security & architecture invariants:
 * - QuickJS NEVER touches the network. The host asynchronously prefetches pure-JS/React
 *   modules declared by `@sprout/compiler`'s `ImportDescriptor[]` in parallel while streaming,
 *   validates origin, byte caps, optional SRI digests, and DOM-only package blocklists,
 *   and hands a bounded synchronous `Map<specifier, source>` into the isolated sandbox.
 * - Never locked into any single CDN: hosts supply ordered `ModuleProvider[]` (local mirror,
 *   esm.sh, jsDelivr, unpkg, cdnjs, or custom authenticated gateway).
 * - Never defines fake truthy `window`/`document` inside QuickJS (isomorphic libs branch on
 *   `typeof window === "undefined"`). Instead, browser-global `ReferenceError`s are classified
 *   into crisp `DOM_API_UNSUPPORTED` diagnostics suggesting registered host components.
 */
import type { ImportDescriptor } from "@sprout/compiler";
import { SPROUT_WORKLOAD_LIMITS } from "./limits";
import type { Diagnostic } from "./types";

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

const SAFE_PKG_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/i;
const SAFE_VERSION_RE = /^[0-9A-Za-z._^~+-]{1,48}$/;
const SAFE_SUBPATH_RE = /^[A-Za-z0-9._/@-]{1,160}$/;

export function parsePackageSpecifier(raw: string): ParsedPackageSpecifier | null {
  if (typeof raw !== "string") return null;
  const spec = raw.trim();
  if (!spec || spec.length > 256 || /[\s\p{C}\\]/u.test(spec)) return null;
  // Block relative paths, URLs, data:, file:, javascript:, node:, and traversal segments.
  if (
    spec.startsWith(".") ||
    spec.startsWith("/") ||
    spec.includes("..") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(spec)
  ) {
    return null;
  }

  let pkgPart: string;
  let rest = "";
  if (spec.startsWith("@")) {
    const firstSlash = spec.indexOf("/");
    if (firstSlash <= 1) return null;
    const secondSlash = spec.indexOf("/", firstSlash + 1);
    if (secondSlash === -1) {
      pkgPart = spec;
    } else {
      pkgPart = spec.slice(0, secondSlash);
      rest = spec.slice(secondSlash + 1);
    }
  } else {
    const slash = spec.indexOf("/");
    if (slash === -1) {
      pkgPart = spec;
    } else {
      pkgPart = spec.slice(0, slash);
      rest = spec.slice(slash + 1);
    }
  }

  let packageName = pkgPart;
  let version: string | undefined;
  const atIdx = pkgPart.startsWith("@") ? pkgPart.indexOf("@", 1) : pkgPart.indexOf("@");
  if (atIdx !== -1) {
    packageName = pkgPart.slice(0, atIdx);
    version = pkgPart.slice(atIdx + 1);
    if (!version || !SAFE_VERSION_RE.test(version)) return null;
  }

  if (!SAFE_PKG_NAME_RE.test(packageName)) return null;
  if (rest && (!SAFE_SUBPATH_RE.test(rest) || rest.includes("//"))) return null;

  return {
    raw: spec,
    packageName,
    ...(version ? { version } : {}),
    ...(rest ? { subpath: rest } : {}),
  };
}

// ---- Built-in CDN & Local Mirror Providers ---------------------------------

export function esmShProvider(origin = "https://esm.sh"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "esm.sh",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `${cleanOrigin}/${pkg}${ver}${sub}?bundle&target=es2020`;
    },
  };
}

export function jsDelivrProvider(origin = "https://cdn.jsdelivr.net"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "jsdelivr",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `${cleanOrigin}/npm/${pkg}${ver}${sub}/+esm`;
    },
  };
}

export function unpkgProvider(origin = "https://unpkg.com"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "unpkg",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "";
      return `${cleanOrigin}/${pkg}${ver}${sub}?module`;
    },
  };
}

export function cdnjsProvider(origin = "https://cdnjs.cloudflare.com"): ModuleProvider {
  const cleanOrigin = origin.replace(/\/+$/, "");
  return {
    name: "cdnjs",
    allowedOrigins: [new URL(cleanOrigin).origin],
    resolveUrl(pkg, version, subpath) {
      const file = subpath || `${pkg}.min.js`;
      return `${cleanOrigin}/ajax/libs/${pkg}/${version}/${file}`;
    },
  };
}

export function localMirrorProvider(opts: {
  readonly name?: string;
  readonly baseUrl: string;
  readonly resolvePath?: (pkg: string, version: string, subpath?: string) => string;
}): ModuleProvider {
  const cleanBase = opts.baseUrl.replace(/\/+$/, "");
  const origin = new URL(cleanBase).origin;
  return {
    name: opts.name ?? "local-mirror",
    allowedOrigins: [origin],
    resolveUrl(pkg, version, subpath) {
      if (opts.resolvePath) {
        const rel = opts.resolvePath(pkg, version, subpath).replace(/^\/+/, "");
        return `${cleanBase}/${rel}`;
      }
      const ver = version ? `@${version}` : "";
      const sub = subpath ? `/${subpath}` : "/index.js";
      return `${cleanBase}/${pkg}${ver}${sub}`;
    },
  };
}

// ---- SRI & UTF-8 helpers ---------------------------------------------------

function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

async function computeSriDigest(
  bytes: Uint8Array,
  algo: "SHA-256" | "SHA-384" | "SHA-512" = "SHA-256",
): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return undefined;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest(algo, copy);
  const prefix = algo.toLowerCase().replace("-", "");
  return `${prefix}-${bytesToBase64(new Uint8Array(digest))}`;
}

async function verifySri(bytes: Uint8Array, expected: string): Promise<boolean> {
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/i.exec(expected.trim());
  if (!match) return false;
  const algoMap = {
    sha256: "SHA-256",
    sha384: "SHA-384",
    sha512: "SHA-512",
  } as const;
  const algo = algoMap[match[1]!.toLowerCase() as keyof typeof algoMap];
  const actual = await computeSriDigest(bytes, algo);
  return actual !== undefined && actual === `${match[1]!.toLowerCase()}-${match[2]!}`;
}

function isAllowedContentType(ct: string | null): boolean {
  if (!ct) return true;
  const mime = ct.split(";", 1)[0]!.trim().toLowerCase();
  return (
    mime === "application/javascript" ||
    mime === "text/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/ecmascript" ||
    mime === "text/ecmascript" ||
    mime === "text/plain"
  );
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ ok: true; text: string; bytes: Uint8Array } | { ok: false; reason: string }> {
  const contentLen = response.headers?.get?.("content-length");
  if (contentLen) {
    const parsedLen = Number(contentLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, reason: `Module exceeds byte cap (${parsedLen} > ${maxBytes} B)` };
    }
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    const bytes = utf8Bytes(text);
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: `Module exceeds byte cap (${bytes.byteLength} > ${maxBytes} B)` };
    }
    return { ok: true, text, bytes };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: `Module exceeds byte cap (>${maxBytes} B)` };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
  return { ok: true, text, bytes: merged };
}

function suggestHostComponentsForPackage(
  pkgName: string,
  hostComponentNames: readonly string[] | undefined,
): string[] {
  if (!hostComponentNames || hostComponentNames.length === 0) return [];
  const lower = pkgName.toLowerCase();
  const hints: string[] = [];
  const wantMap = lower.includes("leaflet") || lower.includes("map");
  const wantChart =
    lower.includes("chart") || lower.includes("echarts") || lower.includes("d3") || lower.includes("cytoscape");
  const wantDiagram = lower.includes("mermaid");
  for (const name of hostComponentNames) {
    const ln = name.toLowerCase();
    if (
      (wantMap && ln.includes("map")) ||
      (wantChart && (ln.includes("chart") || ln.includes("graph") || ln.includes("plot"))) ||
      (wantDiagram && (ln.includes("mermaid") || ln.includes("diagram")))
    ) {
      hints.push(name);
    }
  }
  return hints;
}

interface CacheEntry {
  readonly source: string;
  readonly meta: ResolvedModuleMeta;
}

export class ModuleResolver {
  private readonly policy: ModulePolicy;
  private readonly blockedSet: Set<string>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly maxModuleBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxModules: number;
  private readonly maxCacheEntries: number;

  constructor(policy: ModulePolicy) {
    this.policy = policy;
    this.blockedSet = new Set(DEFAULT_DOM_ONLY_PACKAGES);
    for (const pkg of policy.blockedPackages ?? []) {
      this.blockedSet.add(pkg.toLowerCase());
    }
    this.maxModuleBytes = policy.maxModuleBytes ?? SPROUT_WORKLOAD_LIMITS.maxModuleBytes;
    this.maxTotalBytes = policy.maxTotalBytes ?? SPROUT_WORKLOAD_LIMITS.maxTotalModuleBytes;
    this.maxModules = policy.maxModules ?? SPROUT_WORKLOAD_LIMITS.maxModulesPerCard;
    this.maxCacheEntries = Math.max(1, policy.maxCacheEntries ?? 128);
  }

  get cacheSize(): number {
    return this.cache.size;
  }

  clearCache(): void {
    this.cache.clear();
  }

  /**
   * Resolves and prefetches all imported modules discovered by `@sprout/compiler` in parallel.
   * Returns a synchronous `Record<specifier, source>` ready for `SproutRuntime.registerModules()`.
   */
  async prefetchImports(imports: readonly ImportDescriptor[]): Promise<PrefetchResult> {
    const uniqueSpecs: string[] = [];
    const seen = new Set<string>();
    for (const imp of imports) {
      const spec = imp.specifier;
      if (!spec || seen.has(spec)) continue;
      seen.add(spec);
      uniqueSpecs.push(spec);
    }

    const diagnostics: Diagnostic[] = [];
    const modules: Record<string, string> = Object.create(null);
    const metadata: Record<string, ResolvedModuleMeta> = Object.create(null);

    const nonVirtualSpecs = uniqueSpecs.filter(
      (s) =>
        !BUILTIN_VIRTUAL_SPECIFIERS.has(s) &&
        !(this.policy.virtualModules && Object.hasOwn(this.policy.virtualModules, s)),
    );

    if (nonVirtualSpecs.length > this.maxModules) {
      diagnostics.push({
        code: "MODULE_LOAD_ERROR",
        message: `Import count (${nonVirtualSpecs.length}) exceeds max modules per card (${this.maxModules}).`,
      });
      return { modules, metadata, diagnostics };
    }

    const settled = await Promise.all(
      uniqueSpecs.map((spec) => this.resolveOne(spec)),
    );

    let totalBytes = 0;
    for (const res of settled) {
      if (!res.ok) {
        diagnostics.push(res.diagnostic);
        continue;
      }
      if (res.meta.virtual) {
        metadata[res.meta.specifier] = res.meta;
        continue;
      }
      totalBytes += res.meta.bytes;
      if (totalBytes > this.maxTotalBytes) {
        diagnostics.push({
          code: "MODULE_LOAD_ERROR",
          message: `Cumulative imported module size exceeded limit (${this.maxTotalBytes} bytes) at "${res.meta.specifier}".`,
        });
        continue;
      }
      modules[res.meta.specifier] = res.source;
      metadata[res.meta.specifier] = res.meta;
    }

    return { modules, metadata, diagnostics };
  }

  private async resolveOne(
    rawSpec: string,
  ): Promise<
    | { readonly ok: true; readonly source: string; readonly meta: ResolvedModuleMeta }
    | { readonly ok: false; readonly diagnostic: Diagnostic }
  > {
    if (
      BUILTIN_VIRTUAL_SPECIFIERS.has(rawSpec) ||
      (this.policy.virtualModules && Object.hasOwn(this.policy.virtualModules, rawSpec))
    ) {
      return {
        ok: true,
        source: "",
        meta: {
          specifier: rawSpec,
          packageName: rawSpec,
          version: "virtual",
          provider: "virtual",
          bytes: 0,
          virtual: true,
        },
      };
    }

    const parsed = parsePackageSpecifier(rawSpec);
    if (!parsed) {
      return {
        ok: false,
        diagnostic: {
          code: "MODULE_LOAD_ERROR",
          message: `Disallowed or invalid module specifier "${rawSpec}" (bare package specifiers only).`,
        },
      };
    }

    if (this.blockedSet.has(parsed.packageName.toLowerCase())) {
      const hints = suggestHostComponentsForPackage(parsed.packageName, this.policy.hostComponentNames);
      const hintText =
        hints.length > 0
          ? ` Use registered host component(s): ${hints.map((h) => `<${h}>`).join(", ")}.`
          : " Use a pure-JS/SVG alternative or delegate rich DOM/Canvas/WebGL scenes to an isolated host surface.";
      return {
        ok: false,
        diagnostic: {
          code: "DOM_API_UNSUPPORTED",
          message: `Package "${parsed.packageName}" requires browser DOM/Canvas/WebGL APIs unavailable inside inline QuickJS.${hintText}`,
        },
      };
    }

    const version =
      parsed.version ??
      (this.policy.pinnedVersions && Object.hasOwn(this.policy.pinnedVersions, parsed.packageName)
        ? this.policy.pinnedVersions[parsed.packageName]
        : undefined);

    if (this.policy.allowedPackages === "pinned-only") {
      if (!this.policy.pinnedVersions || !Object.hasOwn(this.policy.pinnedVersions, parsed.packageName)) {
        return {
          ok: false,
          diagnostic: {
            code: "MODULE_LOAD_ERROR",
            message: `Package "${parsed.packageName}" is not in the host's pinned module allowlist.`,
          },
        };
      }
    } else if (Array.isArray(this.policy.allowedPackages)) {
      if (!this.policy.allowedPackages.includes(parsed.packageName)) {
        return {
          ok: false,
          diagnostic: {
            code: "MODULE_LOAD_ERROR",
            message: `Package "${parsed.packageName}" is not allowed by host module policy.`,
          },
        };
      }
    }

    const effectiveVersion = version ?? "latest";
    const cacheKey = `${parsed.packageName}@${effectiveVersion}${parsed.subpath ? `/${parsed.subpath}` : ""}`;
    const cached = this.cache.get(cacheKey);
    if (cached) {
      // Touch LRU
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, cached);
      return {
        ok: true,
        source: cached.source,
        meta: { ...cached.meta, specifier: rawSpec },
      };
    }

    if (this.policy.providers.length === 0) {
      return {
        ok: false,
        diagnostic: {
          code: "MODULE_LOAD_ERROR",
          message: `No module providers configured to load "${rawSpec}".`,
        },
      };
    }

    const fetchFn = this.policy.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      return {
        ok: false,
        diagnostic: {
          code: "MODULE_LOAD_ERROR",
          message: `Host fetch is unavailable to load module "${rawSpec}".`,
        },
      };
    }

    const expectedSri =
      this.policy.sriDigests?.[rawSpec] ??
      this.policy.sriDigests?.[cacheKey] ??
      this.policy.sriDigests?.[parsed.packageName];

    if (this.policy.requireSri && !expectedSri) {
      return {
        ok: false,
        diagnostic: {
          code: "MODULE_LOAD_ERROR",
          message: `SRI digest required by host policy but missing for "${rawSpec}".`,
        },
      };
    }

    const errors: string[] = [];
    for (const provider of this.policy.providers) {
      let urlStr: string;
      try {
        urlStr = provider.resolveUrl(parsed.packageName, effectiveVersion, parsed.subpath);
      } catch (err) {
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        errors.push(`${provider.name}: invalid URL`);
        continue;
      }
      if (
        (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") ||
        parsedUrl.username !== "" ||
        parsedUrl.password !== "" ||
        !provider.allowedOrigins.includes(parsedUrl.origin)
      ) {
        errors.push(`${provider.name}: URL origin "${parsedUrl.origin}" not in allowedOrigins`);
        continue;
      }

      try {
        const res = await fetchFn(urlStr, { redirect: "follow" });
        if (!res.ok) {
          errors.push(`${provider.name}: HTTP ${res.status}`);
          continue;
        }
        if (res.url) {
          try {
            const finalUrl = new URL(res.url);
            if (!provider.allowedOrigins.includes(finalUrl.origin)) {
              errors.push(`${provider.name}: redirected to disallowed origin "${finalUrl.origin}"`);
              continue;
            }
          } catch {
            // Keep proceeding if mock fetch returns non-URL `res.url`.
          }
        }
        const ct = res.headers?.get?.("content-type") ?? null;
        if (!isAllowedContentType(ct)) {
          errors.push(`${provider.name}: disallowed Content-Type "${ct}"`);
          continue;
        }
        const body = await readBoundedBody(res, this.maxModuleBytes);
        if (!body.ok) {
          errors.push(`${provider.name}: ${body.reason}`);
          continue;
        }
        if (expectedSri) {
          const valid = await verifySri(body.bytes, expectedSri);
          if (!valid) {
            errors.push(`${provider.name}: SRI digest mismatch`);
            continue;
          }
        }
        const computedSri = expectedSri ?? (await computeSriDigest(body.bytes, "SHA-256"));
        const meta: ResolvedModuleMeta = {
          specifier: rawSpec,
          packageName: parsed.packageName,
          version: effectiveVersion,
          ...(parsed.subpath ? { subpath: parsed.subpath } : {}),
          provider: provider.name,
          url: urlStr,
          bytes: body.bytes.byteLength,
          ...(computedSri ? { sri: computedSri } : {}),
        };
        this.putCache(cacheKey, { source: body.text, meta });
        return { ok: true, source: body.text, meta };
      } catch (err) {
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    return {
      ok: false,
      diagnostic: {
        code: "MODULE_LOAD_ERROR",
        message: `Failed to load module "${rawSpec}" (${errors.join("; ") || "all providers failed"}).`,
      },
    };
  }

  private putCache(key: string, entry: CacheEntry): void {
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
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
