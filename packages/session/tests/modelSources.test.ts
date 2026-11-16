/// <reference types="node" />
// Sources a real model wrote for the chat demo, kept as fixtures: each must end `ready`
// with a valid frame however it arrives (streamed in chunks of several sizes, or whole).
// MODEL_SOURCES_REPORT=1 prints the matrix; MODEL_SOURCES_ONLY=<substring> runs some.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { modelSources, report, runAll } from "./modelSourcesHarness";

let prepared: Prepared;
beforeAll(async () => {
  // The chat page's engine: one budget of guests for the page.
  prepared = await prepare({ budget: { maxGuests: 40 } });
});

const only = process.env.MODEL_SOURCES_ONLY;
const sources = modelSources().filter((entry) => !only || entry.name.includes(only));

describe("real model sources, streamed in chunks and in one step", () => {
  it.each(sources)("$name ends ready in every chunking", ({ name, source }) => {
    const outcomes = runAll(prepared, source);
    const text = report(name, outcomes);
    if (process.env.MODEL_SOURCES_REPORT) console.log(text);
    for (const o of outcomes) {
      expect(o.status, text).toBe("ready");
      expect(o.nodes, text).toBeGreaterThan(0);
      expect(o.diagnostics, text).toEqual([]);
      expect(o.after.filter((d) => d.code === "RUNTIME_ERROR" || d.code === "INTERRUPTED"), text).toEqual([]);
    }
  });
});
