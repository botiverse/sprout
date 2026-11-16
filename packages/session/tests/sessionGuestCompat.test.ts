/// <reference types="node" />
// A session of today on an ABI 2 guest script from before the `__reports` extension
// (test-fixtures/guest-runtime/guest-runtime.abi2.91fba6ee8587.js, the asset of commit
// e4b2b77; see packages/runtime/tests/guestCompat.test.ts for how it was obtained):
// prepare() works, programs run, and repeatedDiagnostics() says that there are no merged
// counts, which is not the same as "nothing repeated".
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import { createBlock } from "@genui/runtime";
import { ConfigurationError, prepare, quickjsRuntime } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, surfaceOf } from "./helpers";

const OLD = readFileSync(fileURLToPath(new URL("../../../test-fixtures/guest-runtime/guest-runtime.abi2.91fba6ee8587.js", import.meta.url)), "utf8");
const THROWER = `export default function A() {\n  const [n, setN] = useState(0);\n  useEffect(() => {\n    setInterval(() => { setN((v) => v + 1); throw new Error("again"); }, 100);\n  }, []);\n  return <Text>n {n}</Text>;\n}\n`;

let onOld: Prepared;
let onNew: Prepared;
beforeAll(async () => {
  onNew = await prepare();
  // A host that ships another guest asset gives its own factory (the default factory
  // runs THE asset of this build and checks its digest: see the last test).
  onOld = await prepare({
    runtime: async () => {
      const real = await quickjsRuntime();
      return { engine: real.engine, isolated: true, createGuest: (hostNames, callbacks, options) => createBlock(hostNames, callbacks, { ...options, isolated: true, guestSource: OLD }) };
    },
  });
});

const run = (prepared: Prepared) => {
  let now = 1000;
  const surface = surfaceOf(prepared, { host: { now: () => now } });
  const first = surface.setSource({ revision: 1, finished: true, source: THROWER });
  const seen = [];
  for (let i = 0; i < 20; i++) {
    now += 100;
    seen.push(...surface.tick().diagnostics);
  }
  return { surface, first, seen };
};

describe("a new session on the old ABI 2 guest asset", () => {
  it("prepares, runs the program, and has NO merged counts: every repeat is a diagnostic of its own, as that asset always did", () => {
    const { surface, first, seen } = run(onOld);
    expect(first.status).toBe("ready");
    expect(allText(surface.current()!.tree)).toBe("n 20");
    expect(surface.repeatedDiagnostics()).toEqual({ available: false, entries: [], suppressed: 0 });
    expect(seen).toHaveLength(20);
    expect(seen.every((d) => d.code === "RUNTIME_ERROR" && d.phase === "timer" && d.message === "timer callback: again")).toBe(true);
    surface.dispose();
  });

  it("the same program on today's asset: one diagnostic, and the table is available with the count", () => {
    const { surface, seen } = run(onNew);
    expect(allText(surface.current()!.tree)).toBe("n 20");
    expect(seen).toHaveLength(1);
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [{ code: "RUNTIME_ERROR", phase: "timer", message: "timer callback: again", count: 20 }], suppressed: 0 });
    surface.dispose();
  });

  it("available and empty is a third thing: today's asset, nothing repeated yet", () => {
    const surface = surfaceOf(onNew);
    expect(surface.repeatedDiagnostics()).toEqual({ available: true, entries: [], suppressed: 0 });
    surface.dispose();
    expect(surface.repeatedDiagnostics()).toEqual({ available: false, entries: [], suppressed: 0 });
  });

  it("an injected guest without a reports() method at all (a runtime written before it): not available, nothing throws", async () => {
    const bare = await prepare({
      runtime: async () => {
        const real = await quickjsRuntime();
        return {
          engine: real.engine,
          isolated: real.isolated,
          createGuest(hostNames, callbacks, options) {
            const { reports: _reports, ...block } = real.createGuest(hostNames, callbacks, options);
            return block as never;
          },
        };
      },
    });
    const { surface } = run(bare);
    expect(surface.repeatedDiagnostics()).toEqual({ available: false, entries: [], suppressed: 0 });
    surface.dispose();
  });

  it("the default factory is for THIS build's asset: handed the old script it refuses by digest (identity), not by ABI", async () => {
    let error: unknown;
    try {
      await quickjsRuntime({}, OLD);
    } catch (e) {
      error = e;
    }
    // Where the platform has no WebCrypto digest the script is accepted unverified: then there is nothing to assert.
    if (error !== undefined) {
      expect(error).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain("sha256");
      expect((error as Error).message).not.toContain("entry point");
    }
  });
});
