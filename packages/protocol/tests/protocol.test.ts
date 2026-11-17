import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_CODES, DIAGNOSTIC_PHASES, EVENT_ARGUMENTS, EVENT_ARGUMENT_KINDS, EVENT_BINDING_KEYS, EVENT_FIELDS, EVENT_KIND_FIELDS, MAX_EVENT_NAME_CHARS, KIND_NAMES, LIMITS, MAX_DIAGNOSTIC_MESSAGE_CHARS, MAX_EVENT_FIELDS, MAX_EVENT_STRING_CHARS, MAX_GUEST_DIAGNOSTICS, NODE_KEYS, NODE_KINDS, PORTABLE_DEFAULTS, PORTABLE_DEFAULTS_2, PORTABLE_PRIMITIVES, PORTABLE_PRIMITIVES_2, PORTABLE_STYLE_RULES, PORTABLE_SVG_RULES, PORTABLE_UNITS, PRIMITIVES_VERSION, PRIMITIVES_VERSIONS, PRIMITIVE_TAGS, PROFILES, PROTOCOL, REFERENCE_KEYS, WEB_OPEN_EVENTS, isPrimitivesVersion, portableDefaults, portablePrimitives } from "../src/index";
import type { Frame, GuestFrame } from "../src/index";
import catalogSchema from "../schema/genui.catalog.v1.schema.json";
import limitsJson from "../schema/genui.limits.v1.json";
import treeSchema from "../schema/genui.tree.v1.schema.json";
import vectorsSchema from "../schema/genui.vectors.v1.schema.json";
import catalog from "../vectors/catalog.basic.json";
import catalogSvgExtras from "../vectors/catalog.svg-extras.json";
import invalid from "../vectors/invalid.json";
import limits from "../vectors/limits.json";
import open from "../vectors/open.json";
import portable from "../vectors/portable.json";
import primitivesJson from "../schema/genui.primitives.v1.json";
import primitives2Json from "../schema/genui.primitives.v2.json";
import references from "../vectors/references.json";
import semantic from "../vectors/semantic.json";
import svgDefsGradients from "../vectors/svg-defs-gradients.json";
import valid from "../vectors/valid.json";

// The schemas, the TypeScript constants and the vector files say the same thing. ajv
// (draft 2020-12) is a devDependency of this package only; the package itself has none.
const ajv = new Ajv2020({ strict: false, allErrors: true });
ajv.addSchema(treeSchema, "genui.tree.v1.schema.json");
const isFrame = ajv.getSchema("genui.tree.v1.schema.json")!;
const isCompleteFrame = ajv.compile({ $ref: "genui.tree.v1.schema.json#/$defs/completeFrame" });
const isValidatedTree = ajv.compile({ $ref: "genui.tree.v1.schema.json#/$defs/validatedItems" });
const isHandlerArguments = ajv.compile({ $ref: "genui.tree.v1.schema.json#/$defs/handlerArguments" });
const isCatalog = ajv.compile(catalogSchema);
const isVectorFile = ajv.compile(vectorsSchema);

interface Step {
  frame: unknown;
  schemaValid: boolean;
  expect: { tree?: unknown };
}
const FILES = { valid, invalid, references, portable, open, limits, "svg-defs-gradients": svgDefsGradients } as unknown as Record<string, { cases: { name: string; steps: Step[] }[] }>;

describe("the schema and the TypeScript constants agree", () => {
  const defs = treeSchema.$defs;
  it("protocol id, key mapping, kinds and primitive tags", () => {
    expect(treeSchema.properties.protocol.const).toBe(PROTOCOL);
    expect(treeSchema["x-genui-keys"]).toEqual({ node: NODE_KEYS, reference: REFERENCE_KEYS, eventBinding: EVENT_BINDING_KEYS, kind: KIND_NAMES });
    expect(Object.keys(defs.node.properties)).toEqual(Object.keys(NODE_KEYS));
    for (const [key, long] of Object.entries(NODE_KEYS)) expect((defs.node.properties as Record<string, { title: string }>)[key]!.title).toBe(long);
    expect(defs.node.properties.g.enum).toEqual(NODE_KINDS);
    expect(Object.keys(KIND_NAMES)).toEqual(NODE_KINDS);
    expect(treeSchema["x-genui-primitive-tags"]).toEqual(PRIMITIVE_TAGS);
  });
  it("diagnostic codes and phases", () => {
    expect(defs.diagnosticCode.enum).toEqual(DIAGNOSTIC_CODES);
    expect(defs.diagnostic.properties.phase.enum).toEqual(DIAGNOSTIC_PHASES);
    expect(defs.diagnostic.properties.message.maxLength).toBe(MAX_DIAGNOSTIC_MESSAGE_CHARS);
    expect(treeSchema.properties.diagnostics.maxItems).toBe(MAX_GUEST_DIAGNOSTICS);
  });
  it("the input event", () => {
    const event = defs.eventArgument.properties.$event;
    expect(event.maxProperties).toBe(MAX_EVENT_FIELDS);
    expect(event.properties.value.maxLength).toBe(MAX_EVENT_STRING_CHARS);
    expect(Object.fromEntries(Object.entries(event.properties).map(([name, s]) => [name, s.type]))).toEqual(EVENT_FIELDS);
    expect(isHandlerArguments([null, "a", 1, true, { $event: { value: "x", checked: true, type: "change", clientX: 3, shiftKey: false } }])).toBe(true);
    // Step 5: a field that is not listed is not an event field (nothing flat passes by itself).
    expect(isHandlerArguments([{ $event: { other: "y" } }])).toBe(false);
    expect(treeSchema["x-genui-event-arguments"].kinds).toEqual(EVENT_KIND_FIELDS);
    expect(treeSchema["x-genui-event-arguments"].events).toEqual(EVENT_ARGUMENTS);
    expect(Object.keys(EVENT_KIND_FIELDS)).toEqual(EVENT_ARGUMENT_KINDS);
    expect(event.properties.key.maxLength).toBe(MAX_EVENT_NAME_CHARS);
    expect(isHandlerArguments([{ $event: { value: 1 } }])).toBe(false);
    expect(isHandlerArguments([{ $event: { nested: {} } }])).toBe(false);
    expect(isHandlerArguments([{ node: 1 }])).toBe(false);
  });
  it("portable-primitives/2: its own file; /1 and one addition (a span's opacity); a version nobody knows is null", () => {
    expect(PRIMITIVES_VERSION).toBe("portable-primitives/1");
    expect(PRIMITIVES_VERSIONS).toEqual(["portable-primitives/1", "portable-primitives/2"]);
    expect(primitives2Json.version).toBe("portable-primitives/2");
    expect(primitives2Json.primitives).toEqual(PORTABLE_PRIMITIVES_2);
    expect(primitives2Json.defaults).toEqual(PORTABLE_DEFAULTS_2);
    expect(portablePrimitives("portable-primitives/1")).toBe(PORTABLE_PRIMITIVES);
    expect(portablePrimitives("portable-primitives/2")).toBe(PORTABLE_PRIMITIVES_2);
    expect(portablePrimitives("portable-primitives/3")).toBe(null);
    expect(portableDefaults("portable-primitives/3")).toBe(null);
    expect(isPrimitivesVersion("portable-primitives/2")).toBe(true);
    expect(isPrimitivesVersion("portable/1")).toBe(false);
    // /1 as it was: a span takes the seven text styles and nothing else.
    const span1 = PORTABLE_PRIMITIVES.span!.props.style as { properties: Record<string, unknown> };
    expect(Object.keys(span1.properties)).toEqual(["color", "fontSize", "fontWeight", "fontStyle", "textDecoration", "lineHeight", "textAlign"]);
    // /2 differs from /1 in exactly that one property.
    const span2 = PORTABLE_PRIMITIVES_2.span!.props.style as { properties: Record<string, unknown> };
    expect(span2.properties).toEqual({ ...span1.properties, opacity: { kind: "number", min: 0, max: 1 } });
    expect({ ...PORTABLE_PRIMITIVES_2, span: PORTABLE_PRIMITIVES.span }).toEqual(PORTABLE_PRIMITIVES);
    expect(Object.keys(PORTABLE_PRIMITIVES_2)).toEqual(PRIMITIVE_TAGS);
    expect(isCatalog({ components: PORTABLE_PRIMITIVES_2 })).toBe(true);
  });
  it("the portable primitives: the JSON file is the TypeScript constant, and each one is a catalog entry", () => {
    expect(primitivesJson.protocol).toBe(PROTOCOL);
    expect(primitivesJson.version).toBe(PRIMITIVES_VERSION);
    expect(primitivesJson.profiles).toEqual(PROFILES);
    expect(primitivesJson.primitives).toEqual(PORTABLE_PRIMITIVES);
    expect(primitivesJson.defaults).toEqual(PORTABLE_DEFAULTS);
    expect(primitivesJson.units).toEqual(PORTABLE_UNITS);
    expect(primitivesJson.styleRules).toEqual(PORTABLE_STYLE_RULES);
    expect(primitivesJson.svgRules).toEqual(PORTABLE_SVG_RULES);
    expect(primitivesJson.webOpenEvents).toEqual(WEB_OPEN_EVENTS);
    expect(Object.keys(PORTABLE_PRIMITIVES)).toEqual(PRIMITIVE_TAGS);
    expect(isCatalog({ components: PORTABLE_PRIMITIVES }), JSON.stringify(isCatalog.errors?.slice(0, 3))).toBe(true);
  });
  it("limits", () => {
    expect(limitsJson.protocol).toBe(PROTOCOL);
    expect(limitsJson.limits).toEqual(LIMITS);
  });
});

describe("the frame schema", () => {
  const guest: GuestFrame = { protocol: PROTOCOL, runtimeEpoch: 3, frameRevision: 18, root: [{ i: "/0/r", g: "c", t: "Checkbox", p: { checked: true, label: "x" }, e: { change: { h: 23, e: 3 } }, c: [] }] };
  it("takes the guest's frame and the complete frame", () => {
    expect(isFrame(guest)).toBe(true);
    expect(isCompleteFrame(guest)).toBe(false);
    const complete: Frame = { ...guest, surfaceId: "todos-7", sourceRevision: 1, stateRevision: 12 };
    expect(isFrame(complete)).toBe(true);
    expect(isCompleteFrame(complete)).toBe(true);
  });
  it("the complete envelope: surfaceGeneration is optional, an exact integer, and independent of runtimeEpoch (hand-derived cases)", () => {
    const properties = treeSchema.properties;
    // The TypeScript type and the schema name the same host fields.
    const host: Required<Omit<Frame, keyof GuestFrame>> = { surfaceId: "s", surfaceGeneration: 1, sourceRevision: 1, stateRevision: 1, catalogId: "c", catalogVersion: "1", profile: "portable/1" };
    for (const name of Object.keys(host)) expect(properties, name).toHaveProperty(name);
    expect(Object.keys(properties).sort()).toEqual([...Object.keys(host), "protocol", "runtimeEpoch", "frameRevision", "references", "diagnostics", "root"].sort());
    expect(properties.runtimeEpoch.description).not.toMatch(/load count|loads so far/i);
    for (const c of semantic.envelopes.cases) expect(isCompleteFrame(c.frame), c.name).toBe(c.schemaComplete);
  });
  it("a reference or a part definition needs the envelope's references field", () => {
    expect(isFrame({ ...guest, root: [{ r: 1 }] })).toBe(false);
    expect(isFrame({ ...guest, root: [{ i: "/0", g: "c", t: "Text", c: [{ i: "/0/0", g: "c", t: "Text", d: 1 }] }] })).toBe(false);
    expect(isFrame({ ...guest, references: { epoch: 2, baseFrameRevision: 17 }, root: [{ r: 1 }, { i: "/0", g: "c", t: "Text", d: 2 }] })).toBe(true);
    expect(isFrame({ ...guest, references: { epoch: 2 }, root: [] })).toBe(false);
  });
  it("refuses long keys, other kinds, handlers in props' place and extra fields", () => {
    expect(isFrame({ ...guest, root: [{ id: "/0", kind: "component", type: "Text" }] })).toBe(false);
    expect(isFrame({ ...guest, root: [{ i: "/0", g: "n", t: "Text" }] })).toBe(false);
    expect(isFrame({ ...guest, root: [{ i: "/0", g: "c", t: "Text", e: { click: 3 } }] })).toBe(false);
    expect(isFrame({ ...guest, root: [{ i: "/0", g: "c", t: "Text", k: "0" }] })).toBe(false);
    expect(isFrame({ ...guest, extra: 1 })).toBe(false);
  });
});

describe("the vector files", () => {
  it("the catalog is a catalog", () => {
    expect(isCatalog(catalog), JSON.stringify(isCatalog.errors)).toBe(true);
    expect(isCatalog(catalogSvgExtras), JSON.stringify(isCatalog.errors)).toBe(true);
  });
  it.each(Object.entries(FILES))("%s.json has the vector format, and every frame is schema-valid exactly when it says so", (_name, file) => {
    expect(isVectorFile(file), JSON.stringify(isVectorFile.errors?.slice(0, 3))).toBe(true);
    for (const c of file.cases) {
      for (const [index, step] of c.steps.entries()) {
        expect(isFrame(step.frame), `${c.name}, step ${index + 1}`).toBe(step.schemaValid);
        if (step.expect.tree !== undefined) expect(isValidatedTree(step.expect.tree), `${c.name}, step ${index + 1}: expected tree`).toBe(true);
      }
    }
  });
});
