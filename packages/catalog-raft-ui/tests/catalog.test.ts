import { beforeAll, describe, expect, it } from "vitest";
import { PORTABLE_PRIMITIVES, PORTABLE_PRIMITIVES_2, PRIMITIVE_TAGS } from "@genui/protocol";
import type { VNode } from "@genui/protocol";
import { prepare } from "@genui/session";
import type { Prepared } from "@genui/session";
import { capabilityManifest, checkHandlerArguments, eventTextLimit, mergeCatalogs, validateFrame } from "@genui/validator";
import { HOST_COMPONENT_NAMES, PROTOTYPE_CATALOG } from "../../../test-fixtures/prototypeCatalog";
import { CORPUS } from "../../../test-fixtures/genuiExamples";
import { AGENT_GUIDE_EXAMPLE, ELEMENTS_END, ELEMENTS_START, INPUT_VALUE_MAX, RAFT_UI_CATALOG, RAFT_UI_COMPONENTS, RAFT_UI_RENDERERS, RAFT_UI_SVG_EXTRAS, REFERENCE_END, REFERENCE_START, agentGuide, createRaftUiComponents } from "../src/index";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

describe("the catalog data", () => {
  it("has an identity, and is plain JSON", () => {
    expect(RAFT_UI_CATALOG.id).toBe("raft-ui");
    expect(RAFT_UI_CATALOG.version).toMatch(/^0\.102\.2\+\d+$/);
    expect(JSON.parse(JSON.stringify(RAFT_UI_CATALOG))).toEqual(RAFT_UI_CATALOG);
  });

  it("declares the controls' own values, and one limit for a field's value and its change event (ruling 4)", () => {
    expect(RAFT_UI_CATALOG.version).toBe("0.102.2+2");
    const controlled = Object.fromEntries(Object.entries(RAFT_UI_CATALOG.components).filter(([, spec]) => spec.controlledProps).map(([name, spec]) => [name, spec.controlledProps]));
    expect(controlled).toEqual({ Input: ["value"], Checkbox: ["checked"], Switch: ["checked"], Tabs: ["value"] });
    expect(INPUT_VALUE_MAX).toBe(4000);
    expect(RAFT_UI_CATALOG.components.Input!.props.value).toEqual({ kind: "string", max: 4000 });
    expect(eventTextLimit(RAFT_UI_CATALOG, "c", "Input")).toBe(4000);
    // The manifest says the limits that are not the protocol's default.
    expect(capabilityManifest(RAFT_UI_CATALOG, "portable/1").eventTextLimits).toEqual({ Input: 4000, Tabs: 80 });
    // 4000 astral characters (8000 UTF-16 units) pass both ways; 4001 pass neither.
    const frame = (value: string) => ({ protocol: "genui.tree/1", runtimeEpoch: 1, frameRevision: 1, root: [{ i: "/a", g: "c", t: "Input", p: { value }, c: [] }] });
    const emoji = String.fromCodePoint(0x1f600);
    expect(validateFrame(frame(emoji.repeat(4000)), RAFT_UI_CATALOG).rejected).toBe(false);
    expect(checkHandlerArguments("input", [{ $event: { value: emoji.repeat(4000) } }], eventTextLimit(RAFT_UI_CATALOG, "c", "Input")).ok).toBe(true);
    const over = validateFrame(frame(emoji.repeat(4001)), RAFT_UI_CATALOG);
    expect(over.rejected).toBe(true);
    expect(over.diagnostics).toMatchObject([{ code: "LIMIT_EXCEEDED", nodeId: "/a", field: "value" }]);
    expect(checkHandlerArguments("input", [{ $event: { value: emoji.repeat(4001) } }], eventTextLimit(RAFT_UI_CATALOG, "c", "Input")).ok).toBe(false);
    // A label (a display prop) over its limit is dropped and said, never cut; the frame is kept.
    const label = validateFrame({ protocol: "genui.tree/1", runtimeEpoch: 1, frameRevision: 1, root: [{ i: "/a", g: "c", t: "Input", p: { value: "v", label: "l".repeat(121) }, c: [] }] }, RAFT_UI_CATALOG);
    expect([label.rejected, label.diagnostics.map((d) => d.code), (label.tree[0] as { p: unknown }).p]).toEqual([false, ["PROP_DROPPED"], { value: "v" }]);
  });

  it("is the prototype's registry: the same 32 components with the same schemas, events and children rules", () => {
    const capitalised = Object.keys(PROTOTYPE_CATALOG.components).filter((name) => /^[A-Z]/.test(name));
    expect(Object.keys(RAFT_UI_COMPONENTS)).toEqual(capitalised);
    expect(capitalised).toHaveLength(32);
    for (const name of capitalised) expect(JSON.parse(JSON.stringify(RAFT_UI_COMPONENTS[name])), name).toEqual(JSON.parse(JSON.stringify(PROTOTYPE_CATALOG.components[name as keyof typeof PROTOTYPE_CATALOG.components])));
  });

  it("the SVG set is the prototype's: the portable primitives plus this catalog's extras, with the same schemas", () => {
    const lower = Object.keys(PROTOTYPE_CATALOG.components).filter((name) => /^[a-z]/.test(name));
    const primitives = PRIMITIVE_TAGS.filter((tag) => tag !== "div" && tag !== "span");
    expect([...primitives, ...Object.keys(RAFT_UI_SVG_EXTRAS)].sort()).toEqual([...lower].sort());
    for (const name of Object.keys(RAFT_UI_SVG_EXTRAS)) {
      expect(Object.hasOwn(PORTABLE_PRIMITIVES, name), name).toBe(false);
      expect(JSON.parse(JSON.stringify(RAFT_UI_SVG_EXTRAS[name])), name).toEqual(JSON.parse(JSON.stringify(PROTOTYPE_CATALOG.components[name as keyof typeof PROTOTYPE_CATALOG.components])));
    }
    expect(HOST_COMPONENT_NAMES.length).toBe(Object.keys(RAFT_UI_CATALOG.components).length + primitives.length);
  });

  it("merges with another catalog and gives a capability manifest", () => {
    const merged = mergeCatalogs({ id: "host", version: "1" }, RAFT_UI_CATALOG, { components: { Map: { props: {} } } });
    expect(Object.keys(merged.components)).toContain("Map");
    expect(() => mergeCatalogs({ id: "host", version: "1" }, RAFT_UI_CATALOG, { components: { Button: { props: {} } } })).toThrow(/registered by two catalogs/);
    const manifest = capabilityManifest(RAFT_UI_CATALOG, "portable/1");
    expect(manifest).toMatchObject({ catalogId: "raft-ui", profile: "portable/1" });
    expect(Object.keys(manifest.components)).toHaveLength(42);
  });
});

describe("the renderer map", () => {
  it("has an implementation for every catalog entry, and nothing else", () => {
    expect(Object.keys(RAFT_UI_RENDERERS).sort()).toEqual(Object.keys(RAFT_UI_CATALOG.components).sort());
    for (const name of Object.keys(RAFT_UI_RENDERERS)) expect(typeof RAFT_UI_RENDERERS[name], name).toBe("function");
    expect(Object.keys(createRaftUiComponents({ progressLabel: "进度" })).sort()).toEqual(Object.keys(RAFT_UI_RENDERERS).sort());
  });
});

/** The lines between two markers, parsed back into data. */
function parseReference(guide: string, start: string, end: string): Record<string, { children: boolean; props: string[] }> {
  const body = guide.slice(guide.indexOf(start) + start.length, guide.indexOf(end)).trim();
  const out: Record<string, { children: boolean; props: string[] }> = {};
  for (const line of body.split("\n")) {
    const match = /^- `([A-Za-z]+)` \((children|no children)\)(?:: (.*))?$/.exec(line);
    if (!match) throw new Error(`not a reference line: ${line}`);
    // A style prop lists its properties in braces: only the names before a colon at the top level count.
    const props = (match[3] ?? "").replace(/\{[^}]*\}/g, "{}").split("; ").filter(Boolean).map((p) => p.slice(0, p.indexOf(":")));
    out[match[1]!] = { children: match[2] === "children", props };
  }
  return out;
}
const eventProp = (name: string) => `on${name.charAt(0).toUpperCase()}${name.slice(1)}`;
const expectedOf = (components: Record<string, { props: Record<string, unknown>; events?: readonly string[]; children?: boolean }>) =>
  Object.fromEntries(Object.entries(components).map(([name, entry]) => [name, { children: entry.children !== false, props: [...Object.keys(entry.props), ...(entry.events ?? []).map(eventProp)] }]));

describe("the agent guide", () => {
  it("lists exactly the catalog's components, props and events (portable/1 and web-open/1)", () => {
    for (const profile of ["portable/1", "web-open/1"] as const) {
      const guide = agentGuide(RAFT_UI_CATALOG, { profile });
      const listed = parseReference(guide, REFERENCE_START, REFERENCE_END);
      expect(listed, profile).toEqual(expectedOf(RAFT_UI_COMPONENTS));
      expect(Object.keys(listed)).toHaveLength(32);
    }
  });

  it("under portable/1 it also lists exactly the elements a lower-case tag may be", () => {
    const guide = agentGuide(RAFT_UI_CATALOG, { profile: "portable/1" });
    expect(parseReference(guide, ELEMENTS_START, ELEMENTS_END)).toEqual(expectedOf({ ...PORTABLE_PRIMITIVES, ...RAFT_UI_SVG_EXTRAS }));
    expect(agentGuide(RAFT_UI_CATALOG, { profile: "web-open/1" })).not.toContain(ELEMENTS_START);
  });

  it("the elements are those of the primitives version the host names: a span's opacity only under portable-primitives/2", () => {
    const one = agentGuide(RAFT_UI_CATALOG, { profile: "portable/1" });
    expect(agentGuide(RAFT_UI_CATALOG, { profile: "portable/1", primitivesVersion: "portable-primitives/1" })).toBe(one);
    expect(Object.keys(parseReference(one, ELEMENTS_START, ELEMENTS_END).span!.props)).not.toContain("style.opacity");
    expect(one).toContain("takes only the text styles.");
    const two = agentGuide(RAFT_UI_CATALOG, { profile: "portable/1", primitivesVersion: "portable-primitives/2" });
    expect(parseReference(two, ELEMENTS_START, ELEMENTS_END)).toEqual(expectedOf({ ...PORTABLE_PRIMITIVES_2, ...RAFT_UI_SVG_EXTRAS }));
    expect(two).toContain("takes only the text styles and `opacity`");
    // Everything else of the guide is the same text.
    expect(two.replace(/ and `opacity` \(0\.\.1: it fades the\n  span as a whole, it does not hide it and does not change the layout\)/, "").split("\n").filter((line) => !line.startsWith("- `span`"))).toEqual(one.split("\n").filter((line) => !line.startsWith("- `span`")));
    expect(() => agentGuide(RAFT_UI_CATALOG, { profile: "portable/1", primitivesVersion: "portable-primitives/3" as never })).toThrow(/portable-primitives\/3/);
  });

  it("follows the catalog: a component added to it is in the guide, one removed is not", () => {
    const { Avatar: _gone, ...rest } = RAFT_UI_COMPONENTS;
    const other = { id: "x", version: "1", components: { ...rest, Map: { props: { zoom: { kind: "number" as const, min: 1, max: 20 } }, events: ["move"], children: false } } };
    const listed = parseReference(agentGuide(other), REFERENCE_START, REFERENCE_END);
    expect(listed.Avatar).toBeUndefined();
    expect(listed.Map).toEqual({ children: false, props: ["zoom", "onMove"] });
  });

  it("states the rules of its profile, and stays short enough to hand to an agent", () => {
    const open = agentGuide(RAFT_UI_CATALOG, { profile: "web-open/1" });
    for (const rule of ["Any HTML and SVG element", "style={{ ... }}", "<style>", "requestAnimationFrame", "setInterval", "No `script`, `iframe`", "replaced by its `alt` text", "`data:image/png|jpeg|webp;base64,...`", "Prefer them for controls", 'useSharedState("todos", initial)']) {
      expect(open, rule).toContain(rule);
    }
    expect(open.split("\n").length).toBeLessThanOrEqual(142);
    const portable = agentGuide(RAFT_UI_CATALOG);
    expect(portable).toContain("A fixed set of plain elements");
    expect(portable).not.toContain("Any HTML and SVG element");
    // More lines than the open guide: the element reference and the ruled layout / unit rules (step 5).
    expect(portable.split("\n").length).toBeLessThanOrEqual(190);
    for (const rule of ["Numbers, not strings", "lays its children out in a **column**", "not a multiplier", "300 x 150"]) expect(portable, rule).toContain(rule);
    // The host's own sentences replace the prototype's.
    expect(agentGuide(RAFT_UI_CATALOG, { catalogName: "Acme", replyNote: "sends `text` to the agent" })).toContain("## Acme components");
  });

  it("its example renders under both profiles with nothing dropped, and animates from requestAnimationFrame", () => {
    for (const profile of ["portable/1", "web-open/1"] as const) {
      const guide = agentGuide(RAFT_UI_CATALOG, { profile });
      const source = /```genui\n([\s\S]*?)```/.exec(guide)?.[1] ?? "";
      expect(source).toBe(AGENT_GUIDE_EXAMPLE);
      let now = 0;
      const surface = prepared.createSurface({ surfaceId: "guide", catalog: RAFT_UI_CATALOG, profile, host: { now: () => now } });
      const first = surface.setSource({ revision: 1, source, finished: true });
      expect(first.status, profile).toBe("ready");
      expect(first.diagnostics, profile).toEqual([]);
      expect(first.frame!.stats, profile).toMatchObject({ droppedProps: 0, droppedEvents: 0, unknownComponents: 0 });
      const circle = (tree: readonly VNode[]): number[] => {
        const text = JSON.stringify(tree);
        const at = /"t":"circle","p":\{"cx":([\d.]+),"cy":([\d.]+)/.exec(text);
        return at!.slice(1, 3).map(Number);
      };
      const before = circle(first.frame!.tree);
      expect(surface.schedule().frame).toBe(true);
      now = 16;
      surface.tick();
      now = 216;
      const moved = surface.tick();
      expect(moved.changed).toBe(true);
      const after = circle(moved.frame!.tree);
      expect(after[0]).toBeGreaterThan(before[0]!);
      expect(after[1]).not.toBe(before[1]);
      surface.dispose();
    }
  });
});

describe("the prototype's corpus against this catalog", () => {
  it.each(Object.entries(CORPUS))("%s: every component is known, nothing is dropped", (_name, source) => {
    const surface = prepared.createSurface({ surfaceId: "c", catalog: RAFT_UI_CATALOG, host: { now: () => 0 } });
    const result = surface.setSource({ revision: 1, source, finished: true });
    expect(result.status).toBe("ready");
    expect(result.frame!.stats).toMatchObject({ droppedProps: 0, droppedEvents: 0, unknownComponents: 0 });
    surface.dispose();
  });
});
