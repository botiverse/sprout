import { describe, expect, it } from "vitest";
import {
  buildGuestModuleBootstrapSource,
  EsmLoaderError,
  EsmModuleResolver,
  SPROUT_JSX_RUNTIME_SHIM_MODULE_ID,
  SPROUT_REACT_SHIM_MODULE_ID,
  scanEsmModule,
} from "../src/index";
import type { EsmFetcher } from "../src/index";

function mockFetcher(table: Record<string, { body: string; status?: number; finalUrl?: string; redirects?: number }>): EsmFetcher {
  return async (url) => {
    const hit = table[url];
    if (!hit) return { finalUrl: url, status: 404, bodyText: "Not Found" };
    return {
      finalUrl: hit.finalUrl ?? url,
      status: hit.status ?? 200,
      bodyText: hit.body,
      redirectCount: hit.redirects ?? 0,
    };
  };
}

describe("@sprout-ui/esm-loader (v4 §8)", () => {
  it("resolves esm.sh thin entry wrappers + transitive sub-modules and maps react / jsx-runtime to Sprout shims", async () => {
    const fetcher = mockFetcher({
      "https://esm.sh/lucide-mini@0.1.0?target=es2022&external=react%2Creact-dom": {
        body: `/* esm.sh - lucide-mini@0.1.0 */\nexport * from "/v135/lucide-mini@0.1.0/es2022/lucide-mini.mjs";\nexport { default } from "/v135/lucide-mini@0.1.0/es2022/lucide-mini.mjs";\n`,
      },
      "https://esm.sh/v135/lucide-mini@0.1.0/es2022/lucide-mini.mjs": {
        body: `import * as React from "react";\nimport { jsx } from "/v135/react@18.3.1/es2022/jsx-runtime.mjs";\nimport { pathData } from "./icons/star.mjs";\nexport async function helperAllowedBecauseInsideAsyncFn() { return await Promise.resolve(pathData); }\nexport function Star(props) { return jsx("svg", { "data-d": pathData, ...props }); }\n`,
      },
      "https://esm.sh/v135/lucide-mini@0.1.0/es2022/icons/star.mjs": {
        body: `const fakeComment = "// await should be ignored in strings & comments";\nexport const pathData = "M12 2L15 8L22 9";\n`,
      },
    });

    const resolver = new EsmModuleResolver({ fetcher });
    const graph = await resolver.resolveGraph(["https://esm.sh/lucide-mini@0.1.0"]);

    const entryId = graph.entryMap["https://esm.sh/lucide-mini@0.1.0"]!;
    expect(entryId).toBe("https://esm.sh/lucide-mini@0.1.0?target=es2022&external=react%2Creact-dom");
    expect(graph.modules[SPROUT_REACT_SHIM_MODULE_ID]).toBeDefined();
    expect(graph.modules[SPROUT_JSX_RUNTIME_SHIM_MODULE_ID]).toBeDefined();

    const impl = graph.modules["https://esm.sh/v135/lucide-mini@0.1.0/es2022/lucide-mini.mjs"]!;
    expect(impl.source).toContain(`from "${SPROUT_REACT_SHIM_MODULE_ID}"`);
    expect(impl.source).toContain(`from "${SPROUT_JSX_RUNTIME_SHIM_MODULE_ID}"`);
    expect(impl.source).toContain(`from "https://esm.sh/v135/lucide-mini@0.1.0/es2022/icons/star.mjs"`);
    expect(impl.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects Top-Level Await in entry or transitive modules with MODULE_ASYNC_INIT_UNSUPPORTED", async () => {
    const fetcher = mockFetcher({
      "https://esm.sh/tla-pkg@1.0.0?target=es2022&external=react%2Creact-dom": {
        body: `export { value } from "/v135/tla-pkg@1.0.0/es2022/dep.mjs";`,
      },
      "https://esm.sh/v135/tla-pkg@1.0.0/es2022/dep.mjs": {
        body: `const config = await Promise.resolve({ ok: true });\nexport const value = config.ok;\n`,
      },
    });

    const resolver = new EsmModuleResolver({ fetcher });
    await expect(resolver.resolveGraph(["https://esm.sh/tla-pkg@1.0.0"])).rejects.toMatchObject({
      code: "MODULE_ASYNC_INIT_UNSUPPORTED",
    });
  });

  it("rejects undeclared dynamic import(), Node builtins, non-allowlisted/private origins, and byte/module budget overruns", async () => {
    const dynFetcher = mockFetcher({
      "https://esm.sh/dyn@1.0.0?target=es2022&external=react%2Creact-dom": {
        body: `export const load = () => import("https://evil.example/payload.js");`,
      },
    });
    await expect(new EsmModuleResolver({ fetcher: dynFetcher }).resolveGraph(["https://esm.sh/dyn@1.0.0"])).rejects.toMatchObject({
      code: "DYNAMIC_IMPORT_DENIED",
    });

    const nodeFetcher = mockFetcher({
      "https://esm.sh/fs-pkg@1.0.0?target=es2022&external=react%2Creact-dom": {
        body: `import fs from "node:fs"; export default fs;`,
      },
    });
    await expect(new EsmModuleResolver({ fetcher: nodeFetcher }).resolveGraph(["https://esm.sh/fs-pkg@1.0.0"])).rejects.toMatchObject({
      code: "FORBIDDEN_BUILTIN_MODULE",
    });

    await expect(new EsmModuleResolver({ fetcher: dynFetcher }).resolveGraph(["http://127.0.0.1:8080/mod.js"])).rejects.toMatchObject({
      code: "DISALLOWED_ORIGIN",
    });

    await expect(new EsmModuleResolver({ fetcher: dynFetcher }).resolveGraph(["https://unpkg.com/dayjs@1.11.13"])).rejects.toMatchObject({
      code: "DISALLOWED_ORIGIN",
    });

    const bigFetcher = mockFetcher({
      "https://esm.sh/big@1.0.0?target=es2022&external=react%2Creact-dom": {
        body: `export const x = "${"a".repeat(2048)}";`,
      },
    });
    await expect(
      new EsmModuleResolver({ fetcher: bigFetcher, maxTotalBytes: 512 }).resolveGraph(["https://esm.sh/big@1.0.0"]),
    ).rejects.toSatisfy((e: unknown) => e instanceof EsmLoaderError && e.code === "BYTE_BUDGET_EXCEEDED");
  });

  it("enforces v7 §16 R5 & R6: blocks disallowed redirect hops BEFORE requesting them, aborts streaming downloads mid-body on byte budget, handles `return /await/`, and builds ESM namespace bootstrap", async () => {
    // 1. Disallowed intermediate redirect target MUST NOT be fetched!
    const requestedUrls: string[] = [];
    const stubFetchRedirect: typeof fetch = async (input, init) => {
      const url = String(input);
      requestedUrls.push(url);
      expect(init?.redirect).toBe("manual");
      expect(init?.credentials).toBe("omit");
      if (url.startsWith("https://esm.sh/evil-redirect")) {
        return new Response("", {
          status: 302,
          headers: { location: "http://127.0.0.1:8080/internal-secret.mjs" },
        });
      }
      throw new Error(`Forbidden target ${url} should NEVER have been requested!`);
    };

    const redirectResolver = new EsmModuleResolver({ fetchImpl: stubFetchRedirect });
    await expect(redirectResolver.resolveGraph(["https://esm.sh/evil-redirect@1.0.0"])).rejects.toMatchObject({
      code: "DISALLOWED_ORIGIN",
    });
    expect(requestedUrls).toEqual(["https://esm.sh/evil-redirect@1.0.0?target=es2022&external=react%2Creact-dom"]);

    // 2. Redirect hop count exceeding maxRedirects aborts before extra network hops!
    let hopCalls = 0;
    const stubHopLoop: typeof fetch = async (input) => {
      hopCalls += 1;
      const u = new URL(String(input));
      return new Response("", {
        status: 302,
        headers: { location: `https://esm.sh/loop-${hopCalls}.mjs${u.search}` },
      });
    };
    await expect(
      new EsmModuleResolver({ fetchImpl: stubHopLoop, maxRedirects: 2 }).resolveGraph(["https://esm.sh/start@1.0.0"]),
    ).rejects.toMatchObject({ code: "REDIRECT_LIMIT_EXCEEDED" });
    expect(hopCalls).toBe(3); // Initial + 2 allowed redirects; 3rd redirect rejected BEFORE fetching!

    // 3. Multi-chunk ReadableStream exceeding maxTotalBytes cancels mid-stream BEFORE pulling unbounded tail chunks!
    let pulledTail = false;
    let streamCancelled = false;
    const chunkEncoder = new TextEncoder();
    const stubStreamingFetch: typeof fetch = async () => {
      let step = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            step += 1;
            if (step === 1) {
              controller.enqueue(chunkEncoder.encode("export const a = '" + "x".repeat(280) + "';\n"));
            } else if (step === 2) {
              controller.enqueue(chunkEncoder.encode("export const b = '" + "y".repeat(280) + "';\n"));
            } else {
              pulledTail = true;
              controller.enqueue(new Uint8Array(10 * 1024 * 1024));
            }
          },
          cancel() {
            streamCancelled = true;
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(stream, { status: 200 });
    };

    await expect(
      new EsmModuleResolver({ fetchImpl: stubStreamingFetch, maxTotalBytes: 512 }).resolveGraph(["https://esm.sh/stream-bomb@1.0.0"]),
    ).rejects.toMatchObject({ code: "BYTE_BUDGET_EXCEEDED" });
    expect(streamCancelled).toBe(true);
    expect(pulledTail).toBe(false);

    // 4. R6: `return /await/` inside a sync function is a RegExp literal, NOT Top-Level Await!
    expect(() =>
      scanEsmModule(`export function hasAwaitWord(s) { return /await/.test(s); }\nexport default hasAwaitWord;\n`),
    ).not.toThrow();

    // 5. Circular ESM graph + `buildGuestModuleBootstrapSource` namespace registration
    const cycleFetcher = mockFetcher({
      "https://esm.sh/cycle@1.0.0?target=es2022&external=react%2Creact-dom": {
        body: `import { bVal } from "./b.mjs"; export const aVal = 1; export default () => aVal + bVal;`,
      },
      "https://esm.sh/b.mjs": {
        body: `import { aVal } from "./cycle@1.0.0?target=es2022&external=react%2Creact-dom"; export const bVal = (aVal || 0) + 2;`,
      },
    });
    const cycleGraph = await new EsmModuleResolver({ fetcher: cycleFetcher }).resolveGraph(["https://esm.sh/cycle@1.0.0"]);
    const bootstrap = buildGuestModuleBootstrapSource(cycleGraph);
    expect(bootstrap).toContain(`import * as __m0 from "https://esm.sh/cycle@1.0.0?target=es2022&external=react%2Creact-dom";`);
    expect(bootstrap).toContain(`globalThis["__registerModule"]("https://esm.sh/cycle@1.0.0", __m0);`);
  });

  it("enforces Spec v9 §18 R5: fetchTimeoutMs deadline, external AbortSignal cancellation, and maxConcurrentFetches across resolveGraph calls", async () => {
    // 1. Slow fetch exceeding fetchTimeoutMs aborts with FETCH_TIMEOUT!
    const hangingFetch: typeof fetch = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });

    await expect(
      new EsmModuleResolver({ fetchImpl: hangingFetch, fetchTimeoutMs: 25 }).resolveGraph(["https://esm.sh/hang@1.0.0"]),
    ).rejects.toMatchObject({ code: "FETCH_TIMEOUT" });

    // 2. Caller AbortController aborts immediately with FETCH_ABORTED!
    const callerAbort = new AbortController();
    const pending = new EsmModuleResolver({ fetchImpl: hangingFetch, fetchTimeoutMs: 5_000 }).resolveGraph(
      ["https://esm.sh/cancel-me@1.0.0"],
      { signal: callerAbort.signal },
    );
    callerAbort.abort();
    await expect(pending).rejects.toMatchObject({ code: "FETCH_ABORTED" });

    // 3. Concurrent `resolveGraph` calls never exceed `maxConcurrentFetches`!
    let inFlightNow = 0;
    let peakInFlight = 0;
    const boundedFetch: typeof fetch = async (input) => {
      inFlightNow += 1;
      peakInFlight = Math.max(peakInFlight, inFlightNow);
      await new Promise((r) => setTimeout(r, 15));
      inFlightNow -= 1;
      return new Response(`export const id = ${JSON.stringify(String(input))};\n`, { status: 200 });
    };

    const sharedResolver = new EsmModuleResolver({ fetchImpl: boundedFetch, maxConcurrentFetches: 2 });
    await Promise.all([
      sharedResolver.resolveGraph(["https://esm.sh/m1@1.0.0"]),
      sharedResolver.resolveGraph(["https://esm.sh/m2@1.0.0"]),
      sharedResolver.resolveGraph(["https://esm.sh/m3@1.0.0"]),
      sharedResolver.resolveGraph(["https://esm.sh/m4@1.0.0"]),
      sharedResolver.resolveGraph(["https://esm.sh/m5@1.0.0"]),
    ]);
    expect(peakInFlight).toBeLessThanOrEqual(2);
  });
});
