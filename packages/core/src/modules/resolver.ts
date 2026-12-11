import type { ImportDescriptor } from "@sprout-build/compiler";
import { SPROUT_WORKLOAD_LIMITS } from "../limits.js";
import type { Diagnostic } from "../types.js";
import { esmBundleToCjs } from "./esmToCjs.js";
import {
  computeSriDigest,
  extractReexportStubTarget,
  isAllowedContentType,
  parsePackageSpecifier,
  readBoundedBody,
  verifySri,
} from "./specifier.js";
import {
  BUILTIN_VIRTUAL_SPECIFIER_SET as BUILTIN_VIRTUAL_SPECIFIERS,
  DEFAULT_DOM_ONLY_PACKAGES,
  suggestHostComponentsForPackage,
} from "./types.js";
import type { ModulePolicy, PrefetchResult, ResolvedModuleMeta } from "./types.js";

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
   * Resolves and prefetches all imported modules discovered by `@sprout-build/compiler` in parallel.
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
