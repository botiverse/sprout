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
      return `${cleanOrigin}/${pkg}${ver}${sub}?bundle&target=es2020&external=react,react/jsx-runtime`;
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

// ---- Single-file ESM -> CJS Bundle Transform & 1-hop CDN Stub Resolver -----

/**
 * Detects tiny CDN entry stubs (e.g. `esm.sh` entry files like
 * `export * from "/pkg@1.0.0/es2020/pkg.bundle.mjs"; export { default } from "...";`)
 * that exclusively re-export a single relative/root-relative module path.
 */
function extractReexportStubTarget(source: string): string | null {
  if (source.length === 0 || source.length > 2048) return null;
  const stripped = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "")
    .trim();
  if (!stripped) return null;
  const stmts = stripped
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (stmts.length === 0 || stmts.length > 4) return null;
  let target: string | null = null;
  const reexportRe = /^export\s+(?:\*|\{[^}]*\})\s+from\s+(["'])((?:\/|\.\.?\/)[^"']+)\1$/;
  for (const stmt of stmts) {
    const m = reexportRe.exec(stmt);
    if (!m) return null;
    const p = m[2]!;
    if (target === null) {
      target = p;
    } else if (target !== p) {
      return null;
    }
  }
  return target;
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "instanceof",
  "typeof",
  "void",
  "delete",
  "new",
  "do",
  "else",
  "yield",
  "await",
  "of",
]);

function isIdentStartCh(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
}

function isIdentPartCh(c: number): boolean {
  return isIdentStartCh(c) || (c >= 48 && c <= 57);
}

interface EsmToken {
  readonly kind: "ident" | "string" | "punct" | "other";
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly newlineBefore: boolean;
}

function unquoteJsString(raw: string): string {
  if (raw.length < 2) return raw;
  const inner = raw.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  return inner.replace(/\\(['"\\])/g, "$1");
}

function scanNextToken(
  src: string,
  pos: number,
  allowRegex: boolean,
): { token: EsmToken | null; nextPos: number; newlineSkipped: boolean } {
  const len = src.length;
  let i = pos;
  let newlineSkipped = false;

  // Skip whitespace & comments
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 12 || c === 11) {
      i++;
      continue;
    }
    if (c === 10 || c === 13) {
      newlineSkipped = true;
      i++;
      continue;
    }
    if (c === 47 && i + 1 < len) {
      const n = src.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
        continue;
      }
      if (n === 42) {
        i += 2;
        while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) {
          if (src.charCodeAt(i) === 10 || src.charCodeAt(i) === 13) newlineSkipped = true;
          i++;
        }
        i = Math.min(len, i + 2);
        continue;
      }
    }
    break;
  }

  if (i >= len) return { token: null, nextPos: len, newlineSkipped };

  const start = i;
  const c = src.charCodeAt(i);

  // String literal
  if (c === 34 || c === 39) {
    const quote = c;
    i++;
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === quote) {
        i++;
        break;
      }
      i++;
    }
    return {
      token: { kind: "string", text: src.slice(start, i), start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Template literal (consume full balanced template including nested ${...})
  if (c === 96) {
    i++;
    let exprDepth = 0;
    const exprStack: number[] = [];
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (exprDepth === 0) {
        if (ch === 92) {
          i += 2;
          continue;
        }
        if (ch === 96) {
          i++;
          break;
        }
        if (ch === 36 && i + 1 < len && src.charCodeAt(i + 1) === 123) {
          exprStack.push(0);
          exprDepth = 1;
          i += 2;
          continue;
        }
        i++;
      } else {
        // Inside ${...}: skip nested strings/comments/braces safely
        if (ch === 34 || ch === 39) {
          const q = ch;
          i++;
          while (i < len) {
            if (src.charCodeAt(i) === 92) {
              i += 2;
              continue;
            }
            if (src.charCodeAt(i) === q) {
              i++;
              break;
            }
            i++;
          }
          continue;
        }
        if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 47) {
          i += 2;
          while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
          continue;
        }
        if (ch === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) {
          i += 2;
          while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
          i = Math.min(len, i + 2);
          continue;
        }
        if (ch === 123) {
          exprStack[exprStack.length - 1] = (exprStack[exprStack.length - 1] ?? 0) + 1;
          i++;
          continue;
        }
        if (ch === 125) {
          const cur = exprStack[exprStack.length - 1] ?? 0;
          if (cur === 0) {
            exprStack.pop();
            exprDepth = exprStack.length;
          } else {
            exprStack[exprStack.length - 1] = cur - 1;
          }
          i++;
          continue;
        }
        i++;
      }
    }
    return {
      token: { kind: "other", text: "`", start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Regex literal
  if (c === 47 && allowRegex) {
    i++;
    let inClass = false;
    while (i < len) {
      const ch = src.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 91) {
        inClass = true;
      } else if (ch === 93) {
        inClass = false;
      } else if (ch === 47 && !inClass) {
        i++;
        while (i < len && isIdentPartCh(src.charCodeAt(i))) i++;
        break;
      } else if (ch === 10 || ch === 13) {
        break;
      }
      i++;
    }
    return {
      token: { kind: "other", text: "/re/", start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Identifier / keyword
  if (isIdentStartCh(c)) {
    i++;
    while (i < len && isIdentPartCh(src.charCodeAt(i))) i++;
    return {
      token: { kind: "ident", text: src.slice(start, i), start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Number
  if (c >= 48 && c <= 57) {
    i++;
    while (i < len && (isIdentPartCh(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
    return {
      token: { kind: "other", text: src.slice(start, i), start, end: i, newlineBefore: newlineSkipped },
      nextPos: i,
      newlineSkipped,
    };
  }

  // Multi-char punctuators relevant to scanner (`?.`, `...`, `=>`, `++`, `--`)
  if (c === 63 && src.charCodeAt(i + 1) === 46) {
    return {
      token: { kind: "punct", text: "?.", start, end: i + 2, newlineBefore: newlineSkipped },
      nextPos: i + 2,
      newlineSkipped,
    };
  }
  if (c === 61 && src.charCodeAt(i + 1) === 62) {
    return {
      token: { kind: "punct", text: "=>", start, end: i + 2, newlineBefore: newlineSkipped },
      nextPos: i + 2,
      newlineSkipped,
    };
  }
  if ((c === 43 && src.charCodeAt(i + 1) === 43) || (c === 45 && src.charCodeAt(i + 1) === 45)) {
    return {
      token: { kind: "punct", text: src.slice(start, i + 2), start, end: i + 2, newlineBefore: newlineSkipped },
      nextPos: i + 2,
      newlineSkipped,
    };
  }

  return {
    token: { kind: "punct", text: src.charAt(i), start, end: i + 1, newlineBefore: newlineSkipped },
    nextPos: i + 1,
    newlineSkipped,
  };
}

function canRegexFollow(prev: EsmToken | null): boolean {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PREV_KEYWORDS.has(prev.text);
  if (prev.kind === "string" || prev.kind === "other") return false;
  return (
    prev.text !== ")" &&
    prev.text !== "]" &&
    prev.text !== "}" &&
    prev.text !== "++" &&
    prev.text !== "--"
  );
}

function readSpecifierName(tok: EsmToken): string {
  return tok.kind === "string" ? unquoteJsString(tok.text) : tok.text;
}

/**
 * Converts a single-file ES module bundle (from `esm.sh`, `jsDelivr /+esm`, `unpkg`, etc.)
 * into CommonJS (`require` / `exports`) executable inside QuickJS `requireGuest()`.
 * Leaves already-CommonJS bundles untouched (fast zero-change path).
 */
export function esmBundleToCjs(source: string): string {
  const replacements: Array<{ readonly start: number; readonly end: number; readonly text: string }> = [];
  const deferredExports: Array<{ readonly local: string; readonly exported: string }> = [];
  let tempId = 0;

  let pos = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let prev: EsmToken | null = null;

  const peek = (fromPos: number, prevTok: EsmToken | null) =>
    scanNextToken(source, fromPos, canRegexFollow(prevTok));

  const nextDefaultExpr = (varName: string): string =>
    `(${varName}&&typeof ${varName}==="object"&&"default" in ${varName}?${varName}.default:${varName})`;

  while (pos < source.length) {
    const { token, nextPos } = scanNextToken(source, pos, canRegexFollow(prev));
    if (!token) break;

    const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
    const isStmtStart =
      atTopLevel &&
      (prev === null ||
        prev.text === ";" ||
        prev.text === "}" ||
        (token.newlineBefore && prev.text !== "." && prev.text !== "?." && prev.text !== ":"));

    if (isStmtStart && token.kind === "ident" && token.text === "import") {
      const p1 = peek(nextPos, token);
      if (p1.token && p1.token.text !== "." && p1.token.text !== "(") {
        const stmtStart = token.start;
        let curTok: EsmToken | null = p1.token;
        let curPos = p1.nextPos;

        // 1. Side-effect import: `import "spec";`
        if (curTok.kind === "string") {
          const spec = unquoteJsString(curTok.text);
          const semi = peek(curPos, curTok);
          const stmtEnd = semi.token?.text === ";" ? semi.nextPos : curPos;
          replacements.push({ start: stmtStart, end: stmtEnd, text: `require(${JSON.stringify(spec)});` });
          pos = stmtEnd;
          prev = semi.token?.text === ";" ? semi.token : curTok;
          continue;
        }

        // 2. Clause imports: default, namespace, named, or combined
        let defaultBind: string | null = null;
        let namespaceBind: string | null = null;
        const namedBinds: Array<{ imported: string; local: string }> = [];
        let ok = true;

        if (curTok.kind === "ident") {
          defaultBind = curTok.text;
          const afterDef = peek(curPos, curTok);
          curTok = afterDef.token;
          curPos = afterDef.nextPos;
          if (curTok?.text === ",") {
            const afterComma = peek(curPos, curTok);
            curTok = afterComma.token;
            curPos = afterComma.nextPos;
          }
        }

        if (curTok?.text === "*") {
          const asTok = peek(curPos, curTok);
          const nsTok = asTok.token?.text === "as" ? peek(asTok.nextPos, asTok.token) : null;
          if (nsTok?.token?.kind === "ident") {
            namespaceBind = nsTok.token.text;
            const afterNs = peek(nsTok.nextPos, nsTok.token);
            curTok = afterNs.token;
            curPos = afterNs.nextPos;
          } else {
            ok = false;
          }
        } else if (curTok?.text === "{") {
          let innerPos = curPos;
          let innerPrev: EsmToken | null = curTok;
          while (innerPos < source.length) {
            const t = peek(innerPos, innerPrev);
            if (!t.token) {
              ok = false;
              break;
            }
            innerPos = t.nextPos;
            innerPrev = t.token;
            if (t.token.text === "}") break;
            if (t.token.text === ",") continue;
            if (t.token.kind !== "ident" && t.token.kind !== "string") {
              ok = false;
              break;
            }
            const imported = readSpecifierName(t.token);
            let local = imported;
            const maybeAs = peek(innerPos, innerPrev);
            if (maybeAs.token?.kind === "ident" && maybeAs.token.text === "as") {
              const locTok = peek(maybeAs.nextPos, maybeAs.token);
              if (locTok.token?.kind === "ident") {
                local = locTok.token.text;
                innerPos = locTok.nextPos;
                innerPrev = locTok.token;
              } else {
                ok = false;
                break;
              }
            }
            namedBinds.push({ imported, local });
          }
          if (ok) {
            const afterBrace = peek(innerPos, innerPrev);
            curTok = afterBrace.token;
            curPos = afterBrace.nextPos;
          }
        }

        if (ok && curTok?.kind === "ident" && curTok.text === "from") {
          const specRes = peek(curPos, curTok);
          if (specRes.token?.kind === "string") {
            const spec = unquoteJsString(specRes.token.text);
            const semi = peek(specRes.nextPos, specRes.token);
            const stmtEnd = semi.token?.text === ";" ? semi.nextPos : specRes.nextPos;
            const decls: string[] = [];
            if (namespaceBind && !defaultBind && namedBinds.length === 0) {
              decls.push(`${namespaceBind}=require(${JSON.stringify(spec)})`);
            } else {
              const tmp = namespaceBind ?? `__sp_m${tempId++}`;
              decls.push(`${tmp}=require(${JSON.stringify(spec)})`);
              if (defaultBind) decls.push(`${defaultBind}=${nextDefaultExpr(tmp)}`);
              for (const b of namedBinds) {
                if (b.imported === "default") {
                  decls.push(`${b.local}=${nextDefaultExpr(tmp)}`);
                } else {
                  decls.push(`${b.local}=${tmp}[${JSON.stringify(b.imported)}]`);
                }
              }
            }
            replacements.push({ start: stmtStart, end: stmtEnd, text: `var ${decls.join(",")};` });
            pos = stmtEnd;
            prev = semi.token?.text === ";" ? semi.token : specRes.token;
            continue;
          }
        }
      }
    }

    if (isStmtStart && token.kind === "ident" && token.text === "export") {
      const stmtStart = token.start;
      const p1 = peek(nextPos, token);
      if (p1.token) {
        // 1. `export * [as ns] from "spec";`
        if (p1.token.text === "*") {
          let cur = peek(p1.nextPos, p1.token);
          let nsName: string | null = null;
          if (cur.token?.kind === "ident" && cur.token.text === "as") {
            const nameRes = peek(cur.nextPos, cur.token);
            if (nameRes.token?.kind === "ident") {
              nsName = nameRes.token.text;
              cur = peek(nameRes.nextPos, nameRes.token);
            }
          }
          if (cur.token?.kind === "ident" && cur.token.text === "from") {
            const specRes = peek(cur.nextPos, cur.token);
            if (specRes.token?.kind === "string") {
              const spec = unquoteJsString(specRes.token.text);
              const semi = peek(specRes.nextPos, specRes.token);
              const stmtEnd = semi.token?.text === ";" ? semi.nextPos : specRes.nextPos;
              const emit = nsName
                ? `exports.__esModule=true;exports[${JSON.stringify(nsName)}]=require(${JSON.stringify(spec)});`
                : `exports.__esModule=true;Object.assign(exports,require(${JSON.stringify(spec)}));`;
              replacements.push({ start: stmtStart, end: stmtEnd, text: emit });
              pos = stmtEnd;
              prev = semi.token?.text === ";" ? semi.token : specRes.token;
              continue;
            }
          }
        }

        // 2. `export { a, b as c, d as default } [from "spec"];`
        if (p1.token.text === "{") {
          let innerPos = p1.nextPos;
          let innerPrev: EsmToken | null = p1.token;
          const specs: Array<{ local: string; exported: string }> = [];
          let ok = true;
          while (innerPos < source.length) {
            const t = peek(innerPos, innerPrev);
            if (!t.token) {
              ok = false;
              break;
            }
            innerPos = t.nextPos;
            innerPrev = t.token;
            if (t.token.text === "}") break;
            if (t.token.text === ",") continue;
            if (t.token.kind !== "ident" && t.token.kind !== "string") {
              ok = false;
              break;
            }
            const local = readSpecifierName(t.token);
            let exported = local;
            const maybeAs = peek(innerPos, innerPrev);
            if (maybeAs.token?.kind === "ident" && maybeAs.token.text === "as") {
              const expTok = peek(maybeAs.nextPos, maybeAs.token);
              if (expTok.token && (expTok.token.kind === "ident" || expTok.token.kind === "string")) {
                exported = readSpecifierName(expTok.token);
                innerPos = expTok.nextPos;
                innerPrev = expTok.token;
              } else {
                ok = false;
                break;
              }
            }
            specs.push({ local, exported });
          }
          if (ok) {
            const afterBrace = peek(innerPos, innerPrev);
            if (afterBrace.token?.kind === "ident" && afterBrace.token.text === "from") {
              const specRes = peek(afterBrace.nextPos, afterBrace.token);
              if (specRes.token?.kind === "string") {
                const spec = unquoteJsString(specRes.token.text);
                const semi = peek(specRes.nextPos, specRes.token);
                const stmtEnd = semi.token?.text === ";" ? semi.nextPos : specRes.nextPos;
                const tmp = `__sp_re${tempId++}`;
                const assigns = specs.map((s) =>
                  s.local === "default"
                    ? `exports[${JSON.stringify(s.exported)}]=${nextDefaultExpr(tmp)}`
                    : `exports[${JSON.stringify(s.exported)}]=${tmp}[${JSON.stringify(s.local)}]`,
                );
                const emit = `var ${tmp}=require(${JSON.stringify(spec)});exports.__esModule=true;${assigns.join(";")};`;
                replacements.push({ start: stmtStart, end: stmtEnd, text: emit });
                pos = stmtEnd;
                prev = semi.token?.text === ";" ? semi.token : specRes.token;
                continue;
              }
            }
            const stmtEnd = afterBrace.token?.text === ";" ? afterBrace.nextPos : innerPos;
            for (const s of specs) deferredExports.push(s);
            replacements.push({ start: stmtStart, end: stmtEnd, text: ";" });
            pos = stmtEnd;
            prev = afterBrace.token?.text === ";" ? afterBrace.token : innerPrev;
            continue;
          }
        }

        // 3. `export default ...`
        if (p1.token.kind === "ident" && p1.token.text === "default") {
          const p2 = peek(p1.nextPos, p1.token);
          let namedDecl: string | null = null;
          if (p2.token?.kind === "ident") {
            if (p2.token.text === "function") {
              let p3 = peek(p2.nextPos, p2.token);
              if (p3.token?.text === "*") p3 = peek(p3.nextPos, p3.token);
              if (p3.token?.kind === "ident") namedDecl = p3.token.text;
            } else if (p2.token.text === "async") {
              const pFn = peek(p2.nextPos, p2.token);
              if (pFn.token?.kind === "ident" && pFn.token.text === "function") {
                let p3 = peek(pFn.nextPos, pFn.token);
                if (p3.token?.text === "*") p3 = peek(p3.nextPos, p3.token);
                if (p3.token?.kind === "ident") namedDecl = p3.token.text;
              }
            } else if (p2.token.text === "class") {
              const p3 = peek(p2.nextPos, p2.token);
              if (p3.token?.kind === "ident" && p3.token.text !== "extends") {
                namedDecl = p3.token.text;
              }
            }
          }
          if (namedDecl) {
            replacements.push({ start: stmtStart, end: p2.token!.start, text: "" });
            deferredExports.push({ local: namedDecl, exported: "default" });
          } else {
            replacements.push({
              start: stmtStart,
              end: p1.nextPos,
              text: 'exports.__esModule=true;exports["default"]=',
            });
          }
          pos = p1.nextPos;
          prev = p1.token;
          continue;
        }

        // 4. `export [async] function|class Name`
        if (
          p1.token.kind === "ident" &&
          (p1.token.text === "function" || p1.token.text === "class" || p1.token.text === "async")
        ) {
          let nameTok: EsmToken | null = null;
          if (p1.token.text === "async") {
            const pFn = peek(p1.nextPos, p1.token);
            if (pFn.token?.kind === "ident" && pFn.token.text === "function") {
              let pName = peek(pFn.nextPos, pFn.token);
              if (pName.token?.text === "*") pName = peek(pName.nextPos, pName.token);
              if (pName.token?.kind === "ident") nameTok = pName.token;
            }
          } else if (p1.token.text === "function") {
            let pName = peek(p1.nextPos, p1.token);
            if (pName.token?.text === "*") pName = peek(pName.nextPos, pName.token);
            if (pName.token?.kind === "ident") nameTok = pName.token;
          } else if (p1.token.text === "class") {
            const pName = peek(p1.nextPos, p1.token);
            if (pName.token?.kind === "ident") nameTok = pName.token;
          }
          if (nameTok) {
            replacements.push({ start: stmtStart, end: p1.token.start, text: "" });
            deferredExports.push({ local: nameTok.text, exported: nameTok.text });
            pos = p1.token.start;
            prev = null;
            continue;
          }
        }

        // 5. `export const|let|var a = ..., { b, c: d } = ...;`
        if (
          p1.token.kind === "ident" &&
          (p1.token.text === "const" || p1.token.text === "let" || p1.token.text === "var")
        ) {
          replacements.push({ start: stmtStart, end: p1.token.start, text: "" });
          // Scan declared binding names in this variable statement
          let scanPos = p1.nextPos;
          let scanPrev: EsmToken | null = p1.token;
          let inInit = false;
          let dBrace = 0;
          let dParen = 0;
          let dBracket = 0;
          while (scanPos < source.length) {
            const r = peek(scanPos, scanPrev);
            if (!r.token) break;
            const t = r.token;
            const flat = dBrace === 0 && dParen === 0 && dBracket === 0;
            if (flat && t.text === ";") break;
            if (flat && inInit && t.newlineBefore && t.kind === "ident") {
              if (
                t.text === "export" ||
                t.text === "import" ||
                t.text === "const" ||
                t.text === "let" ||
                t.text === "var" ||
                t.text === "function" ||
                t.text === "class" ||
                t.text === "return"
              ) {
                break;
              }
            }
            if (flat && t.text === ",") {
              inInit = false;
              scanPos = r.nextPos;
              scanPrev = t;
              continue;
            }
            if (flat && t.text === "=") {
              inInit = true;
              scanPos = r.nextPos;
              scanPrev = t;
              continue;
            }
            if (!inInit) {
              if (t.kind === "ident") {
                const after = peek(r.nextPos, t);
                // In `{ key: alias }`, skip `key:` and capture `alias`
                if (dBrace > 0 && after.token?.text === ":") {
                  scanPos = after.nextPos;
                  scanPrev = after.token;
                  continue;
                }
                deferredExports.push({ local: t.text, exported: t.text });
              } else if (t.text === "=" && (dBrace > 0 || dBracket > 0)) {
                // Skip default initializer inside destructuring pattern up to `,`, `}`, or `]`
                let pDepth = 0;
                let bDepth = 0;
                let kDepth = 0;
                scanPos = r.nextPos;
                scanPrev = t;
                while (scanPos < source.length) {
                  const dr = peek(scanPos, scanPrev);
                  if (!dr.token) break;
                  const dt = dr.token;
                  if (pDepth === 0 && bDepth === 0 && kDepth === 0 && (dt.text === "," || dt.text === "}" || dt.text === "]")) {
                    break;
                  }
                  if (dt.text === "(") pDepth++;
                  else if (dt.text === ")") pDepth = Math.max(0, pDepth - 1);
                  else if (dt.text === "{") bDepth++;
                  else if (dt.text === "}") bDepth = Math.max(0, bDepth - 1);
                  else if (dt.text === "[") kDepth++;
                  else if (dt.text === "]") kDepth = Math.max(0, kDepth - 1);
                  scanPos = dr.nextPos;
                  scanPrev = dt;
                }
                continue;
              }
            }
            if (t.text === "{") dBrace++;
            else if (t.text === "}") dBrace = Math.max(0, dBrace - 1);
            else if (t.text === "(") dParen++;
            else if (t.text === ")") dParen = Math.max(0, dParen - 1);
            else if (t.text === "[") dBracket++;
            else if (t.text === "]") dBracket = Math.max(0, dBracket - 1);
            scanPos = r.nextPos;
            scanPrev = t;
          }
          pos = p1.token.start;
          prev = null;
          continue;
        }
      }
    }

    if (token.kind === "punct") {
      if (token.text === "{") braceDepth++;
      else if (token.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (token.text === "(") parenDepth++;
      else if (token.text === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (token.text === "[") bracketDepth++;
      else if (token.text === "]") bracketDepth = Math.max(0, bracketDepth - 1);
    }
    prev = token;
    pos = nextPos;
  }

  if (replacements.length === 0 && deferredExports.length === 0) {
    return source;
  }

  let out = "";
  let cursor = 0;
  for (const r of replacements) {
    out += source.slice(cursor, r.start) + r.text;
    cursor = r.end;
  }
  out += source.slice(cursor);

  if (deferredExports.length > 0) {
    const assigns = deferredExports.map((e) => `exports[${JSON.stringify(e.exported)}]=${e.local};`).join("");
    out += `\nexports.__esModule=true;${assigns}`;
  }
  return out;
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
        let activeUrl = urlStr;
        let res = await fetchFn(activeUrl, { redirect: "follow" });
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
            activeUrl = finalUrl.toString();
          } catch {
            // Keep proceeding if mock fetch returns non-URL `res.url`.
          }
        }
        let ct = res.headers?.get?.("content-type") ?? null;
        if (!isAllowedContentType(ct)) {
          errors.push(`${provider.name}: disallowed Content-Type "${ct}"`);
          continue;
        }
        let body = await readBoundedBody(res, this.maxModuleBytes);
        if (!body.ok) {
          errors.push(`${provider.name}: ${body.reason}`);
          continue;
        }

        // Follow 1-hop same-origin CDN entry stubs (e.g. `esm.sh` re-exporting `/pkg@ver/...bundle.mjs`).
        const stubTarget = extractReexportStubTarget(body.text);
        if (stubTarget) {
          let hopUrl: URL;
          try {
            hopUrl = new URL(stubTarget, activeUrl);
          } catch {
            errors.push(`${provider.name}: invalid re-export target "${stubTarget}"`);
            continue;
          }
          if (
            (hopUrl.protocol !== "https:" && hopUrl.protocol !== "http:") ||
            hopUrl.username !== "" ||
            hopUrl.password !== "" ||
            !provider.allowedOrigins.includes(hopUrl.origin)
          ) {
            errors.push(`${provider.name}: re-export target origin "${hopUrl.origin}" not in allowedOrigins`);
            continue;
          }
          res = await fetchFn(hopUrl.toString(), { redirect: "follow" });
          if (!res.ok) {
            errors.push(`${provider.name}: hop HTTP ${res.status}`);
            continue;
          }
          if (res.url) {
            try {
              const hopFinal = new URL(res.url);
              if (!provider.allowedOrigins.includes(hopFinal.origin)) {
                errors.push(`${provider.name}: hop redirected to disallowed origin "${hopFinal.origin}"`);
                continue;
              }
              activeUrl = hopFinal.toString();
            } catch {
              activeUrl = hopUrl.toString();
            }
          } else {
            activeUrl = hopUrl.toString();
          }
          ct = res.headers?.get?.("content-type") ?? null;
          if (!isAllowedContentType(ct)) {
            errors.push(`${provider.name}: hop disallowed Content-Type "${ct}"`);
            continue;
          }
          body = await readBoundedBody(res, this.maxModuleBytes);
          if (!body.ok) {
            errors.push(`${provider.name}: ${body.reason}`);
            continue;
          }
        }

        if (expectedSri) {
          const valid = await verifySri(body.bytes, expectedSri);
          if (!valid) {
            errors.push(`${provider.name}: SRI digest mismatch`);
            continue;
          }
        }
        const computedSri = expectedSri ?? (await computeSriDigest(body.bytes, "SHA-256"));
        const executableSource = esmBundleToCjs(body.text);
        const meta: ResolvedModuleMeta = {
          specifier: rawSpec,
          packageName: parsed.packageName,
          version: effectiveVersion,
          ...(parsed.subpath ? { subpath: parsed.subpath } : {}),
          provider: provider.name,
          url: activeUrl,
          bytes: body.bytes.byteLength,
          ...(computedSri ? { sri: computedSri } : {}),
        };
        this.putCache(cacheKey, { source: executableSource, meta });
        return { ok: true, source: executableSource, meta };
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
