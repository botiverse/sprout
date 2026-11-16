import { beforeAll, describe, expect, it } from "vitest";
import { ADVERSARIAL_SOURCES } from "../../../test-fixtures/adversarialSources";
import { CELL_SOURCES } from "../../../test-fixtures/cellSources";
import { CORPUS, COUNTER_SOURCE, MINI_TABLE_SOURCE } from "../../../test-fixtures/genuiExamples";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { feed, shape, surfaceOf } from "./helpers";

// Spec section 4: a source that streams in and a source that arrives whole end the same.

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const SOURCES: Record<string, string> = { ...CORPUS, counter: COUNTER_SOURCE, table: MINI_TABLE_SOURCE, ...ADVERSARIAL_SOURCES, ...CELL_SOURCES };

describe.each([
  ["default (incremental)", {}],
  ["cells and references", { cells: true }],
  ["not incremental", { incremental: false }],
])("streaming equals one-shot: %s", (_mode, compiler) => {
  it.each(Object.entries(SOURCES))("%s", (_name, source) => {
    const whole = surfaceOf(prepared, { compiler });
    const one = whole.setSource({ revision: 1, source, finished: true });
    expect(one.status).toBe("ready");
    expect(one.changed).toBe(true);
    const expected = shape(one.frame!.tree);
    expect(one.frame!.envelope).toMatchObject({ protocol: "genui.tree/1", surfaceId: "s1", sourceRevision: 1, stateRevision: 0 });
    whole.dispose();

    for (const size of [16, 64, 256]) {
      const surface = surfaceOf(prepared, { compiler });
      const results = feed(surface, source, size);
      // While it streams the status is never "ready", and the revision of a frame is the stream's.
      for (const r of results) {
        expect(["empty", "preview"]).toContain(r.status);
        if (r.frame) expect(r.frame.envelope.sourceRevision).toBe(1);
      }
      const end = surface.finishSource({ revision: 1, length: source.length });
      expect(end.status).toBe("ready");
      expect(shape(surface.current()!.tree), `chunks of ${size}`).toBe(expected);
      expect(surface.current()!.envelope.sourceRevision).toBe(1);
      surface.dispose();
    }
  });
});

describe("frames of a stream", () => {
  it("frame revisions only grow, and an unchanged subtree keeps its object", () => {
    const surface = surfaceOf(prepared);
    let last = 0;
    let kept = 0;
    let previous: unknown = null;
    for (const r of feed(surface, CORPUS.medium, 64)) {
      if (!r.frame) continue;
      expect(r.frame.envelope.frameRevision).toBeGreaterThan(last);
      last = r.frame.envelope.frameRevision;
      const first = r.frame.tree[0];
      if (typeof first === "object" && typeof first.c[0] === "object") {
        if (previous === first.c[0]) kept++;
        previous = first.c[0];
      }
    }
    expect(last).toBeGreaterThan(3);
    expect(kept).toBeGreaterThan(0);
    surface.dispose();
  });
});
