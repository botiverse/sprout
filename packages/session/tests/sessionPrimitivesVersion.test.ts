// The primitives version is the host's choice per surface (beside the profile): /1 when
// it does not say, and /1 draws what it always drew. /2 adds a span's opacity. A version
// this session does not know is refused when the surface is created.
import { beforeAll, describe, expect, it } from "vitest";
import { PRIMITIVES_VERSIONS } from "@genui/protocol";
import type { VNode } from "@genui/protocol";
import { ConfigurationError, prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { find, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

// What the habit tracker of the self-use session wrote: a dimmed word.
const SOURCE = `export default function A() {
  return (
    <div style={{ opacity: 0.9 }}>
      streak <span style={{ opacity: 0.6, fontWeight: "bold" }}>3 days</span>
    </div>
  );
}
`;
const spanStyle = (tree: readonly VNode[]) => find(tree, (n) => n.t === "span")!.p.style;

describe("primitivesVersion", () => {
  it("not named, or portable-primitives/1: a span's opacity is dropped (PROP_DROPPED), the rest of its style stays", () => {
    for (const options of [{}, { primitivesVersion: "portable-primitives/1" as const }]) {
      const surface = surfaceOf(prepared, options);
      const result = surface.setSource({ revision: 1, finished: true, source: SOURCE });
      expect(result.status).toBe("ready");
      expect(result.diagnostics).toMatchObject([{ code: "PROP_DROPPED", message: '<span>: style property "opacity" was dropped' }]);
      expect(spanStyle(result.frame!.tree)).toEqual({ fontWeight: 700 });
      expect(result.frame!.stats.droppedProps).toBe(1);
      surface.dispose();
    }
  });

  it("portable-primitives/2: the opacity is kept as given; nothing is dropped; streamed and one-shot agree", () => {
    const surface = surfaceOf(prepared, { primitivesVersion: "portable-primitives/2" });
    const result = surface.setSource({ revision: 1, finished: true, source: SOURCE });
    expect(result).toMatchObject({ status: "ready", diagnostics: [] });
    expect(spanStyle(result.frame!.tree)).toEqual({ opacity: 0.6, fontWeight: 700 });
    surface.dispose();

    const streamed = surfaceOf(prepared, { primitivesVersion: "portable-primitives/2" });
    for (let offset = 0; offset < SOURCE.length; offset += 7) streamed.appendSource({ revision: 1, offset, text: SOURCE.slice(offset, offset + 7) });
    expect(streamed.finishSource({ revision: 1, length: SOURCE.length })).toMatchObject({ status: "ready", diagnostics: [] });
    expect(spanStyle(streamed.current()!.tree)).toEqual({ opacity: 0.6, fontWeight: 700 });
    streamed.dispose();
  });

  it("two surfaces of one engine, one of each version, do not affect each other", () => {
    const one = surfaceOf(prepared, { surfaceId: "one" });
    const two = surfaceOf(prepared, { surfaceId: "two", primitivesVersion: "portable-primitives/2" });
    expect(spanStyle(two.setSource({ revision: 1, finished: true, source: SOURCE }).frame!.tree)).toHaveProperty("opacity", 0.6);
    expect(spanStyle(one.setSource({ revision: 1, finished: true, source: SOURCE }).frame!.tree)).not.toHaveProperty("opacity");
    one.dispose();
    two.dispose();
  });

  it("other refused configurations keep their own code", () => {
    let error: unknown;
    try {
      surfaceOf(prepared, { surfaceGeneration: -1 });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigurationError);
    expect((error as ConfigurationError).code).toBe("INVALID_CONFIGURATION");
  });

  it("a version this session does not know: ConfigurationError at createSurface, naming it and the known ones", () => {
    expect(PRIMITIVES_VERSIONS).toEqual(["portable-primitives/1", "portable-primitives/2"]);
    for (const version of ["portable-primitives/3", "portable/2", "", 2]) {
      let error: unknown;
      try {
        surfaceOf(prepared, { primitivesVersion: version as never });
      } catch (e) {
        error = e;
      }
      expect(error, String(version)).toBeInstanceOf(ConfigurationError);
      expect((error as Error).message).toContain("portable-primitives/1, portable-primitives/2");
      // Said as what it is: a capability this session does not have, not a malformed value.
      expect((error as ConfigurationError).code).toBe("UNSUPPORTED_CAPABILITY");
    }
  });
});
