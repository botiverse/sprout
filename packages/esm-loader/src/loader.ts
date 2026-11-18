import { scanEsmModule, rewriteModuleSpecifiers } from "./scanner";
import {
  EsmLoaderError,
  SPROUT_JSX_RUNTIME_SHIM_MODULE_ID,
  SPROUT_REACT_SHIM_MODULE_ID,
} from "./types";
import type {
  EsmFetchConstraints,
  EsmFetcher,
  EsmFetchResult,
  EsmResolverOptions,
  LockedModuleEntry,
  LockedModuleGraph,
} from "./types";

const DEFAULT_ALLOWED_ORIGINS = ["https://esm.sh"] as const;
const DEFAULT_MAX_MODULES = 16;
const DEFAULT_MAX_TOTAL_BYTES = 512 * 1024;
const DEFAULT_MAX_REDIRECTS = 4;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_CONCURRENT_FETCHES = 4;

const FORBIDDEN_BUILTINS = new Set([
  "fs",
  "path",
  "os",
  "child_process",
  "net",
  "tls",
  "http",
  "https",
  "dgram",
  "worker_threads",
  "vm",
  "process",
]);

/**
 * Literal URL hostname blocklist for loopback/private IPv4/IPv6/local suffixes.
 * NOTE (Spec v9 §18 R5): This checks URL hostname literals only — it is NOT DNS resolution.
 * Default `allowedOrigins` remains strictly pinned to `["https://esm.sh"]`. Any host widening
 * `allowedOrigins` MUST enforce DNS/socket-level private-IP filtering and cancellation in its transport layer.
 */
function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower === "0.0.0.0" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower.startsWith("127.") ||
    lower.startsWith("10.") ||
    lower.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(lower) ||
    lower.startsWith("169.254.")
  ) {
    return true;
  }
  return false;
}

/** Built-in ES module sources bound to real guest React runtime hooks & context stack inside QuickJS (v7 §16 R6). */
export const SPROUT_REACT_SHIM_ESM_SOURCE = `const R = globalThis.React;
export default R;
export const createElement = R.createElement;
export const Fragment = R.Fragment;
export const useState = R.useState;
export const useSharedState = globalThis.useSharedState;
export const useAction = globalThis.useAction;
export const useReducedMotion = globalThis.useReducedMotion;
export const useReducer = R.useReducer;
export const useMemo = R.useMemo;
export const useCallback = R.useCallback;
export const useRef = R.useRef;
export const useEffect = R.useEffect;
export const createContext = R.createContext;
export const useContext = R.useContext;
export const forwardRef = R.forwardRef;
export const memo = R.memo;
`;

export const SPROUT_JSX_RUNTIME_SHIM_ESM_SOURCE = `const h = globalThis.h;
export const Fragment = globalThis.Fragment;
export function jsx(type, props, key) {
  const p = key !== undefined ? Object.assign({}, props, { key }) : props;
  return h(type, p);
}
export const jsxs = jsx;
export const jsxDEV = jsx;
`;

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function byteLengthUtf8(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function readBodyWithinByteBudget(res: Response, maxBytes: number, urlForError: string): Promise<string> {
  const clHeader = res.headers.get("content-length");
  if (clHeader !== null) {
    const declaredLength = Number(clHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new EsmLoaderError(
        "BYTE_BUDGET_EXCEEDED",
        `Declared Content-Length (${declaredLength}) exceeds remaining ESM byte budget (${maxBytes})`,
        urlForError,
      );
    }
  }

  if (!res.body) {
    return "";
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new EsmLoaderError(
          "BYTE_BUDGET_EXCEEDED",
          `Streaming download exceeded remaining ESM byte budget (${maxBytes} bytes)`,
          urlForError,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(receivedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Credential-free manual-redirect streaming fetcher (Cody 0bfc12c0 & Spec v9 §18 R5):
 * - Uses `redirect: "manual"` and validates EVERY redirect target against `allowedOrigins` + private-IP literal blocklist
 *   BEFORE issuing the next HTTP request (never letting `fetch` follow redirects to disallowed/internal origins).
 * - Enforces a per-fetch deadline (`timeoutMs`, default 10,000 ms) + optional caller `AbortSignal` via `AbortController`.
 * - Checks `Content-Length` up front and cancels the `ReadableStream` mid-flight the instant accumulated bytes exceed `maxBytes`.
 */
function defaultCredentialFreeFetcher(
  fetchImpl: typeof fetch = globalThis.fetch,
  defaultAllowedOrigins: readonly string[] = DEFAULT_ALLOWED_ORIGINS,
  defaultMaxBytes: number = DEFAULT_MAX_TOTAL_BYTES,
  defaultMaxRedirects: number = DEFAULT_MAX_REDIRECTS,
  defaultTimeoutMs: number = DEFAULT_FETCH_TIMEOUT_MS,
): EsmFetcher {
  return async (initialUrl: string, constraints?: EsmFetchConstraints) => {
    const allowedOrigins = constraints?.allowedOrigins ?? defaultAllowedOrigins;
    const maxBytes = constraints?.maxBytes ?? defaultMaxBytes;
    const maxRedirects = constraints?.maxRedirects ?? defaultMaxRedirects;
    const timeoutMs = constraints?.timeoutMs ?? defaultTimeoutMs;
    const externalSignal = constraints?.signal;

    let currentUrl = validateAllowedUrl(initialUrl, allowedOrigins).toString();
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) {
        throw new EsmLoaderError("FETCH_ABORTED", `Fetch aborted before starting ${currentUrl}`, currentUrl);
      }
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(new Error("ESM fetch timeout"));
          }, timeoutMs)
        : null;

    try {
      for (let hop = 0; ; hop += 1) {
        let res: Response;
        try {
          res = await fetchImpl(currentUrl, {
            method: "GET",
            credentials: "omit",
            redirect: "manual",
            referrerPolicy: "no-referrer",
            signal: controller.signal,
          });
        } catch (err) {
          if (timedOut) {
            throw new EsmLoaderError("FETCH_TIMEOUT", `Module fetch timed out after ${timeoutMs}ms: ${currentUrl}`, currentUrl);
          }
          if (externalSignal?.aborted || controller.signal.aborted) {
            throw new EsmLoaderError("FETCH_ABORTED", `Module fetch aborted: ${currentUrl}`, currentUrl);
          }
          throw err;
        }

        if (res.type === "opaqueredirect" || res.status === 0) {
          await res.body?.cancel().catch(() => {});
          throw new EsmLoaderError(
            "DISALLOWED_ORIGIN",
            `Opaque redirect from ${currentUrl} cannot be verified before following`,
            currentUrl,
          );
        }

        if (REDIRECT_STATUSES.has(res.status)) {
          await res.body?.cancel().catch(() => {});
          if (hop + 1 > maxRedirects) {
            throw new EsmLoaderError(
              "REDIRECT_LIMIT_EXCEEDED",
              `Redirect limit (${maxRedirects}) exceeded while fetching ${initialUrl}`,
              currentUrl,
            );
          }
          const location = res.headers.get("location");
          if (!location) {
            throw new EsmLoaderError("FETCH_FAILED", `HTTP ${res.status} redirect missing Location header`, currentUrl);
          }
          let resolvedNext: string;
          try {
            resolvedNext = new URL(location, currentUrl).toString();
          } catch {
            throw new EsmLoaderError("DISALLOWED_MODULE_SPECIFIER", `Invalid redirect Location "${location}"`, currentUrl);
          }
          // Validate redirect target BEFORE issuing the next network request!
          currentUrl = validateAllowedUrl(resolvedNext, allowedOrigins).toString();
          continue;
        }

        if (res.status < 200 || res.status >= 300) {
          await res.body?.cancel().catch(() => {});
          return {
            finalUrl: currentUrl,
            status: res.status,
            bodyText: "",
            redirectCount: hop,
          };
        }

        // If `res.url` is populated and differs, verify it too before reading body
        const finalUrl = res.url ? validateAllowedUrl(res.url, allowedOrigins).toString() : currentUrl;
        let bodyText: string;
        try {
          bodyText = await readBodyWithinByteBudget(res, maxBytes, finalUrl);
        } catch (err) {
          if (timedOut) {
            throw new EsmLoaderError("FETCH_TIMEOUT", `Module body read timed out after ${timeoutMs}ms: ${finalUrl}`, finalUrl);
          }
          if (externalSignal?.aborted || controller.signal.aborted) {
            throw new EsmLoaderError("FETCH_ABORTED", `Module body read aborted: ${finalUrl}`, finalUrl);
          }
          throw err;
        }
        return {
          finalUrl,
          status: res.status,
          bodyText,
          redirectCount: hop,
        };
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  };
}

function mapReactShimIfApplicable(specifier: string): string | null {
  const trimmed = specifier.trim();
  if (trimmed === "react" || trimmed === SPROUT_REACT_SHIM_MODULE_ID) {
    return SPROUT_REACT_SHIM_MODULE_ID;
  }
  if (
    trimmed === "react/jsx-runtime" ||
    trimmed === "react/jsx-dev-runtime" ||
    trimmed === SPROUT_JSX_RUNTIME_SHIM_MODULE_ID
  ) {
    return SPROUT_JSX_RUNTIME_SHIM_MODULE_ID;
  }
  // Also catch esm.sh transitive paths to react itself (e.g. `/v135/react@18.3.1/es2022/react.mjs` or `https://esm.sh/react@...`)
  if (/^(?:https:\/\/esm\.sh)?\/(?:v\d+\/)?react(?:@[^/]+)?(?:\/(?:es\d+\/)?jsx(?:-dev)?-runtime(?:\.mjs)?)?$/.test(trimmed)) {
    return trimmed.includes("jsx") ? SPROUT_JSX_RUNTIME_SHIM_MODULE_ID : SPROUT_REACT_SHIM_MODULE_ID;
  }
  if (/^(?:https:\/\/esm\.sh)?\/(?:v\d+\/)?react@[^/]+\/es\d+\/react\.mjs$/.test(trimmed)) {
    return SPROUT_REACT_SHIM_MODULE_ID;
  }
  return null;
}

function validateAllowedUrl(rawUrl: string, allowedOrigins: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EsmLoaderError("DISALLOWED_MODULE_SPECIFIER", `Invalid module URL: ${rawUrl}`, rawUrl);
  }
  if (parsed.protocol !== "https:") {
    throw new EsmLoaderError("DISALLOWED_ORIGIN", `Only https: ESM origins are permitted (${rawUrl})`, rawUrl);
  }
  if (parsed.username || parsed.password) {
    throw new EsmLoaderError("DISALLOWED_ORIGIN", `Credentials in module URL are forbidden (${rawUrl})`, rawUrl);
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    throw new EsmLoaderError("DISALLOWED_ORIGIN", `Private or loopback host is forbidden (${parsed.hostname})`, rawUrl);
  }
  if (!allowedOrigins.includes(parsed.origin)) {
    throw new EsmLoaderError(
      "DISALLOWED_ORIGIN",
      `Module origin ${parsed.origin} is not in allowlist [${allowedOrigins.join(", ")}]`,
      rawUrl,
    );
  }
  return parsed;
}

/**
 * Ensures top-level `https://esm.sh/<pkg>` entry URLs request ES2022 output and mark `react` external
 * so transitive React components bind to the single Sprout guest React shim rather than bundling a DOM React copy.
 */
export function canonicalizeEntryEsmUrl(specifier: string, allowedOrigins: readonly string[] = DEFAULT_ALLOWED_ORIGINS): string {
  const url = validateAllowedUrl(specifier, allowedOrigins);
  // Only add default query params on package entry URLs (not already-resolved `/v135/.../*.mjs` subpaths)
  if (!url.pathname.endsWith(".mjs") && !url.pathname.endsWith(".js")) {
    if (!url.searchParams.has("target")) url.searchParams.set("target", "es2022");
    const existingExt = url.searchParams.get("external");
    if (!existingExt) {
      url.searchParams.set("external", "react,react-dom");
    } else if (!existingExt.split(",").includes("react")) {
      url.searchParams.set("external", `${existingExt},react`);
    }
  }
  return url.toString();
}

/**
 * Resolves, validates, and locks the complete transitive static ESM dependency closure for a set of
 * entry specifiers (v4 §8):
 * - Follows `esm.sh` thin entry wrappers (`export * from "/pkg@ver/es2022/pkg.mjs"`) and same-origin sub-imports;
 * - Maps `"react"` and `"react/jsx-runtime"` (at every layer) to the built-in guest shims;
 * - Rejects Top-Level `await` (`MODULE_ASYNC_INIT_UNSUPPORTED`), dynamic `import()` (`DYNAMIC_IMPORT_DENIED`),
 *   Node builtins (`FORBIDDEN_BUILTIN_MODULE`), disallowed origins, redirect chains, and module/byte budget overruns;
 * - Produces a deterministic, content-hashed `LockedModuleGraph` ready for synchronous QuickJS execution.
 */
export class EsmModuleResolver {
  private readonly allowedOrigins: readonly string[];
  private readonly maxModules: number;
  private readonly maxTotalBytes: number;
  private readonly maxRedirects: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxConcurrentFetches: number;
  private readonly fetcher: EsmFetcher;
  private readonly integrityPins: Readonly<Record<string, string>>;
  private readonly sourceCache = new Map<string, EsmFetchResult>();
  private cachedBytes = 0;
  private activeFetchCount = 0;
  private readonly fetchWaitQueue: Array<() => void> = [];

  private async acquireFetchSlot(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new EsmLoaderError("FETCH_ABORTED", "Module resolution aborted while waiting for fetch concurrency slot");
    }
    if (this.activeFetchCount < this.maxConcurrentFetches) {
      this.activeFetchCount += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          const idx = this.fetchWaitQueue.indexOf(wake);
          if (idx >= 0) this.fetchWaitQueue.splice(idx, 1);
          reject(new EsmLoaderError("FETCH_ABORTED", "Module resolution aborted while queued for fetch slot"));
        };
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
        this.fetchWaitQueue.push(wake);
      });
      this.activeFetchCount += 1;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeFetchCount = Math.max(0, this.activeFetchCount - 1);
      const next = this.fetchWaitQueue.shift();
      if (next) next();
    };
  }

  private putCacheBounded(url: string, result: EsmFetchResult): void {
    // R5: Never cache failed HTTP responses, and bound total cache entries & bytes!
    if (result.status < 200 || result.status >= 300) return;
    const entryBytes = byteLengthUtf8(result.bodyText);
    if (entryBytes > this.maxTotalBytes) return;
    while (
      this.sourceCache.size >= this.maxModules * 2 ||
      (this.sourceCache.size > 0 && this.cachedBytes + entryBytes > this.maxTotalBytes)
    ) {
      const oldestKey = this.sourceCache.keys().next().value;
      if (oldestKey === undefined) break;
      const evicted = this.sourceCache.get(oldestKey);
      this.sourceCache.delete(oldestKey);
      if (evicted) this.cachedBytes = Math.max(0, this.cachedBytes - byteLengthUtf8(evicted.bodyText));
    }
    this.sourceCache.set(url, result);
    this.cachedBytes += entryBytes;
  }

  constructor(options?: EsmResolverOptions) {
    this.allowedOrigins = options?.allowedOrigins ?? DEFAULT_ALLOWED_ORIGINS;
    this.maxModules = options?.maxModules ?? DEFAULT_MAX_MODULES;
    this.maxTotalBytes = options?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    this.fetchTimeoutMs = options?.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.maxConcurrentFetches = Math.max(1, options?.maxConcurrentFetches ?? DEFAULT_MAX_CONCURRENT_FETCHES);
    this.fetcher =
      options?.fetcher ??
      defaultCredentialFreeFetcher(
        options?.fetchImpl ?? globalThis.fetch,
        this.allowedOrigins,
        this.maxTotalBytes,
        this.maxRedirects,
        this.fetchTimeoutMs,
      );
    this.integrityPins = options?.integrityPins ?? {};
  }

  async resolveGraph(
    entrySpecifiers: readonly string[],
    callOptions?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<LockedModuleGraph> {
    const entryMap: Record<string, string> = {};
    const modules: Record<string, LockedModuleEntry> = {};
    let totalBytes = 0;
    let needsReactShim = false;
    let needsJsxShim = false;
    const effectiveTimeoutMs = callOptions?.timeoutMs ?? this.fetchTimeoutMs;
    const callSignal = callOptions?.signal;

    const visitUrl = async (targetUrl: string): Promise<string> => {
      if (callSignal?.aborted) {
        throw new EsmLoaderError("FETCH_ABORTED", `Resolution aborted before visiting ${targetUrl}`, targetUrl);
      }
      const checked = validateAllowedUrl(targetUrl, this.allowedOrigins);
      const normalizedUrl = checked.toString();
      if (modules[normalizedUrl]) return normalizedUrl;

      const remoteCount = Object.keys(modules).filter(
        (k) => k !== SPROUT_REACT_SHIM_MODULE_ID && k !== SPROUT_JSX_RUNTIME_SHIM_MODULE_ID,
      ).length;
      if (remoteCount + 1 > this.maxModules) {
        throw new EsmLoaderError(
          "MODULE_COUNT_LIMIT_EXCEEDED",
          `Module dependency graph exceeds limit of ${this.maxModules} modules`,
          normalizedUrl,
        );
      }

      const remainingBytes = Math.max(0, this.maxTotalBytes - totalBytes);
      let fetched = this.sourceCache.get(normalizedUrl);
      if (fetched && byteLengthUtf8(fetched.bodyText) > remainingBytes) {
        throw new EsmLoaderError(
          "BYTE_BUDGET_EXCEEDED",
          `Cached module ${normalizedUrl} exceeds remaining byte budget (${remainingBytes} bytes)`,
          normalizedUrl,
        );
      }
      if (!fetched) {
        const releaseSlot = await this.acquireFetchSlot(callSignal);
        try {
          fetched = await this.fetcher(normalizedUrl, {
            maxBytes: remainingBytes,
            maxRedirects: this.maxRedirects,
            allowedOrigins: this.allowedOrigins,
            timeoutMs: effectiveTimeoutMs,
            signal: callSignal,
          });
        } catch (err) {
          if (err instanceof EsmLoaderError) {
            throw err;
          }
          throw new EsmLoaderError(
            "FETCH_FAILED",
            `Failed to fetch ${normalizedUrl}: ${err instanceof Error ? err.message : String(err)}`,
            normalizedUrl,
          );
        } finally {
          releaseSlot();
        }
        this.putCacheBounded(normalizedUrl, fetched);
      }

      if ((fetched.redirectCount ?? 0) > this.maxRedirects) {
        throw new EsmLoaderError("REDIRECT_LIMIT_EXCEEDED", `Redirect limit exceeded for ${normalizedUrl}`, normalizedUrl);
      }
      if (fetched.status < 200 || fetched.status >= 300) {
        throw new EsmLoaderError("FETCH_FAILED", `HTTP ${fetched.status} while loading ${normalizedUrl}`, normalizedUrl);
      }

      const finalChecked = validateAllowedUrl(fetched.finalUrl || normalizedUrl, this.allowedOrigins);
      const canonicalId = finalChecked.toString();
      if (modules[canonicalId]) return canonicalId;

      const rawSource = fetched.bodyText;
      const bytes = byteLengthUtf8(rawSource);
      if (totalBytes + bytes > this.maxTotalBytes) {
        throw new EsmLoaderError(
          "BYTE_BUDGET_EXCEEDED",
          `Total ESM module bytes (${totalBytes + bytes}) exceed limit (${this.maxTotalBytes})`,
          canonicalId,
        );
      }
      totalBytes += bytes;

      const rawHash = await sha256Hex(rawSource);
      const expectedPin = this.integrityPins[canonicalId] ?? this.integrityPins[normalizedUrl];
      if (expectedPin && expectedPin !== rawHash) {
        throw new EsmLoaderError(
          "INTEGRITY_MISMATCH",
          `SHA-256 mismatch for ${canonicalId}: expected ${expectedPin}, got ${rawHash}`,
          canonicalId,
        );
      }

      // Scan static imports/re-exports, rejecting TLA & dynamic import()
      const scanned = scanEsmModule(rawSource, canonicalId);
      const resolvedChildMap = new Map<string, string>();

      // Reserve placeholder to handle cycles cleanly without infinite recursion
      modules[canonicalId] = {
        canonicalId,
        sourceUrl: canonicalId,
        sha256: rawHash,
        byteLength: bytes,
        imports: [],
        source: rawSource,
      };

      for (const span of scanned.specifiers) {
        const childSpec = span.rawSpecifier;
        const shim = mapReactShimIfApplicable(childSpec);
        if (shim) {
          if (shim === SPROUT_REACT_SHIM_MODULE_ID) needsReactShim = true;
          if (shim === SPROUT_JSX_RUNTIME_SHIM_MODULE_ID) needsJsxShim = true;
          resolvedChildMap.set(childSpec, shim);
          continue;
        }
        if (childSpec.startsWith("node:") || FORBIDDEN_BUILTINS.has(childSpec)) {
          throw new EsmLoaderError(
            "FORBIDDEN_BUILTIN_MODULE",
            `Node/system builtin module "${childSpec}" is not available in GenUI`,
            childSpec,
          );
        }
        let childUrl: URL;
        if (childSpec.startsWith("https://") || childSpec.startsWith("http://")) {
          childUrl = validateAllowedUrl(childSpec, this.allowedOrigins);
        } else if (childSpec.startsWith("/") || childSpec.startsWith("./") || childSpec.startsWith("../")) {
          childUrl = new URL(childSpec, finalChecked);
          validateAllowedUrl(childUrl.toString(), this.allowedOrigins);
        } else {
          throw new EsmLoaderError(
            "DISALLOWED_MODULE_SPECIFIER",
            `Unresolved bare specifier "${childSpec}" inside ${canonicalId}`,
            childSpec,
          );
        }
        const childCanonical = await visitUrl(childUrl.toString());
        resolvedChildMap.set(childSpec, childCanonical);
      }

      const rewrittenSource = rewriteModuleSpecifiers(
        rawSource,
        scanned.specifiers,
        (raw) => resolvedChildMap.get(raw) ?? raw,
      );
      const rewrittenBytes = byteLengthUtf8(rewrittenSource);
      const addedRewrittenBytes = Math.max(0, rewrittenBytes - bytes);
      if (totalBytes + addedRewrittenBytes > this.maxTotalBytes) {
        throw new EsmLoaderError(
          "BYTE_BUDGET_EXCEEDED",
          `Rewritten ESM graph bytes (${totalBytes + addedRewrittenBytes}) exceed limit (${this.maxTotalBytes})`,
          canonicalId,
        );
      }
      totalBytes += addedRewrittenBytes;
      const rewrittenHash = await sha256Hex(rewrittenSource);

      modules[canonicalId] = {
        canonicalId,
        sourceUrl: canonicalId,
        sha256: rewrittenHash,
        byteLength: rewrittenBytes,
        imports: Array.from(new Set(resolvedChildMap.values())),
        source: rewrittenSource,
      };
      return canonicalId;
    };

    for (const rawSpec of entrySpecifiers) {
      const shim = mapReactShimIfApplicable(rawSpec);
      if (shim) {
        if (shim === SPROUT_REACT_SHIM_MODULE_ID) needsReactShim = true;
        if (shim === SPROUT_JSX_RUNTIME_SHIM_MODULE_ID) needsJsxShim = true;
        entryMap[rawSpec] = shim;
        continue;
      }
      if (rawSpec.startsWith("node:") || FORBIDDEN_BUILTINS.has(rawSpec)) {
        throw new EsmLoaderError("FORBIDDEN_BUILTIN_MODULE", `Builtin module "${rawSpec}" is forbidden`, rawSpec);
      }
      const entryUrl = canonicalizeEntryEsmUrl(rawSpec, this.allowedOrigins);
      const canonicalId = await visitUrl(entryUrl);
      entryMap[rawSpec] = canonicalId;
    }

    if (needsReactShim) {
      const shimBytes = byteLengthUtf8(SPROUT_REACT_SHIM_ESM_SOURCE);
      if (totalBytes + shimBytes > this.maxTotalBytes) {
        throw new EsmLoaderError("BYTE_BUDGET_EXCEEDED", "React shim exceeds remaining module byte budget", SPROUT_REACT_SHIM_MODULE_ID);
      }
      totalBytes += shimBytes;
      modules[SPROUT_REACT_SHIM_MODULE_ID] = {
        canonicalId: SPROUT_REACT_SHIM_MODULE_ID,
        sourceUrl: SPROUT_REACT_SHIM_MODULE_ID,
        sha256: await sha256Hex(SPROUT_REACT_SHIM_ESM_SOURCE),
        byteLength: shimBytes,
        imports: [],
        source: SPROUT_REACT_SHIM_ESM_SOURCE,
      };
    }
    if (needsJsxShim) {
      const jsxBytes = byteLengthUtf8(SPROUT_JSX_RUNTIME_SHIM_ESM_SOURCE);
      if (totalBytes + jsxBytes > this.maxTotalBytes) {
        throw new EsmLoaderError("BYTE_BUDGET_EXCEEDED", "JSX shim exceeds remaining module byte budget", SPROUT_JSX_RUNTIME_SHIM_MODULE_ID);
      }
      totalBytes += jsxBytes;
      modules[SPROUT_JSX_RUNTIME_SHIM_MODULE_ID] = {
        canonicalId: SPROUT_JSX_RUNTIME_SHIM_MODULE_ID,
        sourceUrl: SPROUT_JSX_RUNTIME_SHIM_MODULE_ID,
        sha256: await sha256Hex(SPROUT_JSX_RUNTIME_SHIM_ESM_SOURCE),
        byteLength: jsxBytes,
        imports: [],
        source: SPROUT_JSX_RUNTIME_SHIM_ESM_SOURCE,
      };
    }

    return {
      entryMap,
      modules,
      totalBytes,
    };
  }
}

/**
 * Generates an ES module bootstrap script for QuickJS (`evalCode(..., { type: "module" })` or `vm.evaluate(..., asModule = true)`)
 * that imports each locked entry module namespace and registers it on `globalThis[registerFnName](specifier, namespace)`.
 *
 * Compatible with `@genui/compiler`'s CommonJS import output:
 * - `import D from "m"` -> `const D = require("m").default` (`namespace.default` is preserved!)
 * - `import { a } from "m"` -> `const { a } = require("m")`
 * - `import * as ns from "m"` -> `const ns = require("m")`
 * - `import "m"` -> `require("m")`
 */
export function buildGuestModuleBootstrapSource(
  graph: LockedModuleGraph,
  registerFnName = "__registerModule",
): string {
  const entries = Object.entries(graph.entryMap);
  if (entries.length === 0) return "";
  const imports: string[] = [];
  const calls: string[] = [];
  entries.forEach(([rawSpec, canonicalId], idx) => {
    const alias = `__m${idx}`;
    imports.push(`import * as ${alias} from ${JSON.stringify(canonicalId)};`);
    calls.push(`globalThis[${JSON.stringify(registerFnName)}](${JSON.stringify(rawSpec)}, ${alias});`);
  });
  return `${imports.join("\n")}\n${calls.join("\n")}\n`;
}
