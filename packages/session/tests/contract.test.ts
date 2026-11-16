import Ajv2020 from "ajv/dist/2020";
import { beforeAll, describe, expect, it } from "vitest";
import type { SandboxBlock } from "@genui/runtime";
import { ADVERSARIAL_SOURCES } from "../../../test-fixtures/adversarialSources";
import { CELL_SOURCES } from "../../../test-fixtures/cellSources";
import { CORPUS, COUNTER_SOURCE } from "../../../test-fixtures/genuiExamples";
import treeSchema from "../../protocol/schema/genui.tree.v1.schema.json";
import { prepare, quickjsRuntime } from "../src/index";
import type { Prepared, Surface } from "../src/index";
import { PROTOTYPE_CATALOG, PROTOTYPE_OPEN_CATALOG, eventOf, feed, find, surfaceOf } from "./helpers";

// The contract between the guest runtime and the published schema, kept as a test: every
// frame a real guest emits (render, dispatch, tick; full trees and reference mode) is
// valid against genui.tree.v1.schema.json, every tree the session hands out is valid
// against $defs/validatedItems, and its envelope against $defs/completeFrame.
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(treeSchema, "tree");
const isGuestFrame = ajv.getSchema("tree")!;
const isValidatedTree = ajv.compile({ $ref: "tree#/$defs/validatedItems" });
const isCompleteEnvelope = ajv.compile({ $ref: "tree#/$defs/completeFrame" });

let prepared: Prepared;
const guestFrames: string[] = [];
beforeAll(async () => {
  prepared = await prepare({
    runtime: async () => {
      const real = await quickjsRuntime();
      return {
        engine: real.engine,
        isolated: real.isolated,
        createGuest(hostNames, callbacks, options) {
          const block = real.createGuest(hostNames, callbacks, options);
          const keep = (json: string): string => {
            if (json) guestFrames.push(json);
            return json;
          };
          const recorded: SandboxBlock = {
            ...block,
            render: (full) => keep(block.render(full)),
            dispatch: (id, args) => keep(block.dispatch(id, args)),
            loadShared: (json) => keep(block.loadShared(json)),
            tick: (now) => {
              const text = block.tick(now);
              const frame = (JSON.parse(text) as { t: unknown }).t;
              if (frame) guestFrames.push(JSON.stringify(frame));
              return text;
            },
          };
          return recorded;
        },
      };
    },
  });
});

const check = (surface: Surface, at: string): void => {
  const frame = surface.current();
  if (!frame) return;
  expect(isValidatedTree(frame.tree), `${at}: tree ${JSON.stringify(isValidatedTree.errors?.slice(0, 2))}`).toBe(true);
  expect(isCompleteEnvelope({ ...frame.envelope, root: [] }), `${at}: envelope ${JSON.stringify(isCompleteEnvelope.errors?.slice(0, 2))}`).toBe(true);
};

const SOURCES: Record<string, string> = { ...CORPUS, counter: COUNTER_SOURCE, ...ADVERSARIAL_SOURCES, ...CELL_SOURCES };

describe.each([
  ["full trees, portable/1", { catalog: PROTOTYPE_CATALOG }],
  ["references, portable/1", { catalog: PROTOTYPE_CATALOG, compiler: { cells: true } }],
  ["references, web-open/1", { catalog: PROTOTYPE_OPEN_CATALOG, profile: "web-open/1" as const, compiler: { cells: true } }],
])("real guest frames are schema-valid: %s", (_mode, options) => {
  it.each(Object.entries(SOURCES))("%s", (name, source) => {
    guestFrames.length = 0;
    let now = 0;
    const surface = surfaceOf(prepared, { ...options, host: { now: () => now } });
    for (const _result of feed(surface, source, 48)) check(surface, `${name} while streaming`);
    // A click and a tick in the preview, when there is something to click.
    const preview = surface.current();
    const clickable = preview ? find(preview.tree, (n) => n.e.click !== undefined) : undefined;
    if (preview && clickable) surface.dispatch(eventOf(preview, clickable));
    now += 1000;
    surface.tick();
    surface.finishSource({ revision: 1 });
    check(surface, `${name} finished`);
    const done = surface.current();
    const button = done ? find(done.tree, (n) => n.e.click !== undefined) : undefined;
    if (done && button) surface.dispatch(eventOf(done, button));
    now += 1000;
    surface.tick();
    check(surface, `${name} after an event and a tick`);
    surface.dispose();

    expect(guestFrames.length).toBeGreaterThan(0);
    for (const [index, text] of guestFrames.entries()) {
      expect(isGuestFrame(JSON.parse(text)), `${name}, guest frame ${index + 1}: ${JSON.stringify(isGuestFrame.errors?.slice(0, 2))}`).toBe(true);
    }
  });
});
