export type EsmLoaderErrorCode =
  | "DISALLOWED_MODULE_SPECIFIER"
  | "DISALLOWED_ORIGIN"
  | "REDIRECT_LIMIT_EXCEEDED"
  | "MODULE_COUNT_LIMIT_EXCEEDED"
  | "BYTE_BUDGET_EXCEEDED"
  | "LIMIT_EXCEEDED"
  | "MODULE_ASYNC_INIT_UNSUPPORTED"
  | "MODULE_NOT_READY"
  | "MODULE_REQUIRES_DOM"
  | "DYNAMIC_IMPORT_DENIED"
  | "FORBIDDEN_BUILTIN_MODULE"
  | "INTEGRITY_MISMATCH"
  | "FETCH_TIMEOUT"
  | "FETCH_ABORTED"
  | "FETCH_FAILED";

export class EsmLoaderError extends Error {
  readonly phase = "module" as const;
  readonly origin = "host" as const;

  constructor(
    readonly code: EsmLoaderErrorCode,
    message: string,
    readonly specifier?: string,
  ) {
    super(Array.from(message).slice(0, 300).join(""));
    this.name = "EsmLoaderError";
  }
}

export interface LockedModuleEntry {
  readonly canonicalId: string;
  readonly sourceUrl: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly imports: readonly string[];
  readonly source: string;
}

export interface LockedModuleGraph {
  /** Entry specifier -> canonical module ID in `modules`. */
  readonly entryMap: Readonly<Record<string, string>>;
  /** Canonical module ID -> locked ES module source & metadata (ready for QuickJS native ESM loader). */
  readonly modules: Readonly<Record<string, LockedModuleEntry>>;
  readonly totalBytes: number;
}

export interface EsmFetchConstraints {
  readonly maxBytes: number;
  readonly maxRedirects: number;
  readonly allowedOrigins: readonly string[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface EsmFetchResult {
  readonly finalUrl: string;
  readonly status: number;
  readonly bodyText: string;
  readonly redirectCount?: number;
}

export type EsmFetcher = (url: string, constraints?: EsmFetchConstraints) => Promise<EsmFetchResult>;

export interface EsmResolverOptions {
  readonly allowedOrigins?: readonly string[];
  readonly maxModules?: number;
  readonly maxTotalBytes?: number;
  readonly maxRedirects?: number;
  /** Default deadline in milliseconds for each module fetch / graph resolution (default: 10,000 ms). */
  readonly fetchTimeoutMs?: number;
  /** Maximum concurrent network fetches across this resolver instance (default: 4). */
  readonly maxConcurrentFetches?: number;
  readonly fetcher?: EsmFetcher;
  /** Optional underlying `fetch` implementation used by the default manual-redirect streaming fetcher. */
  readonly fetchImpl?: typeof fetch;
  /** Optional pinned integrity map (`canonicalIdOrUrl -> expected sha256 hex`). */
  readonly integrityPins?: Readonly<Record<string, string>>;
}

export const SPROUT_REACT_SHIM_MODULE_ID = "__sprout__/react";
export const SPROUT_JSX_RUNTIME_SHIM_MODULE_ID = "__sprout__/jsx-runtime";
