import { describe, expect, it } from "vitest";
import { BudgetError, prepare } from "../src/index";
import { PROTOTYPE_CATALOG, allText, click, codes, feed } from "./helpers";

const SHARED = `export default function A() {
  const [n, setN] = useSharedState("n", 0);
  return <Stack><Text>n {n} </Text><Button onClick={() => setN(n + 1)}>+</Button><Button onClick={() => raft.reply("hi")}>say</Button></Stack>;
}
`;

describe("capabilities are never accepted and ignored", () => {
  it("says what is implemented; a capability that is not is a diagnostic at once, and its use an error with that code", async () => {
    const prepared = await prepare();
    const surface = prepared.createSurface({ surfaceId: "s", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 }, capabilities: { useAction: true, modules: true, reducedMotion: true, sharedState: true, teleport: 1 } });
    expect(surface.capabilities()).toEqual({ sharedState: true, reply: true, openLink: true, timers: true, useAction: false, actionResults: false, modules: false, reducedMotion: false, teleport: false });
    const first = surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const save = useAction("save");\n  return <Text>x</Text>;\n}\n` });
    // The four that were asked for and do not exist, then the program's own use of one.
    expect(first.diagnostics.filter((d) => d.phase === "engine").map((d) => d.code)).toEqual(["UNSUPPORTED_CAPABILITY", "UNSUPPORTED_CAPABILITY", "UNSUPPORTED_CAPABILITY", "UNSUPPORTED_CAPABILITY"]);
    expect(first.diagnostics.find((d) => d.phase === "render")).toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
    expect(first.status).toBe("final-invalid");
    // An import is named as unavailable too (the message is the runtime's).
    const imported = surface.setSource({ revision: 2, finished: true, source: `import x from "left-pad";\nexport default function A() {\n  return <Text>x</Text>;\n}\n` });
    expect(imported.status).toBe("final-invalid");
    expect(imported.diagnostics.map((d) => d.message).join(" ")).toContain("import is not supported");
    // A plain program still works after both.
    expect(surface.setSource({ revision: 3, finished: true, source: SHARED })).toMatchObject({ status: "ready", inert: false });
    surface.dispose();
  });

  it("a host switches an implemented capability off: the request is suppressed and taken back", async () => {
    const prepared = await prepare();
    const surface = prepared.createSurface({ surfaceId: "s", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 }, initialState: { revision: 1, state: { n: 0 } }, capabilities: { sharedState: false, reply: false } });
    surface.setSource({ revision: 1, finished: true, source: SHARED });
    const write = click(surface, "+");
    expect([write.effects, codes(write), allText(surface.current()!.tree)]).toEqual([[], ["EFFECT_SUPPRESSED"], "n 0 +say"]);
    const say = click(surface, "say");
    expect([say.effects, codes(say)]).toEqual([[], ["EFFECT_SUPPRESSED"]]);
    expect(surface.capabilities()).toMatchObject({ sharedState: false, reply: false, openLink: true });
    surface.dispose();
  });
});

describe("the page's budget for guest instances", () => {
  it("a finish that needs a second instance for the switch fails with LIMIT_EXCEEDED instead of going over; with room it switches", async () => {
    const tight = await prepare({ budget: { maxGuests: 1 } });
    const surface = tight.createSurface({ surfaceId: "s", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } });
    feed(surface, SHARED, 16);
    expect(surface.status()).toBe("preview");
    const end = surface.finishSource({ revision: 1 });
    expect(end).toMatchObject({ status: "final-invalid", inert: true, inertReason: "final-invalid", changed: false });
    expect(codes(end)).toEqual(["LIMIT_EXCEEDED"]);
    expect(allText(surface.current()!.tree)).toBe("n 0 +say");
    // The one instance of the budget is taken: a second surface cannot be made.
    expect(() => tight.createSurface({ surfaceId: "t", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } })).toThrow(BudgetError);
    surface.dispose();
    // Disposing gives the room back.
    tight.createSurface({ surfaceId: "t", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } }).dispose();

    const roomy = await prepare({ budget: { maxGuests: 2, maxGuestMemoryBytes: 64 * 1024 * 1024 } });
    const other = roomy.createSurface({ surfaceId: "s", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } });
    feed(other, SHARED, 16);
    expect(other.finishSource({ revision: 1 })).toMatchObject({ status: "ready", inert: false });
    // After the switch one instance is alive again: there is room for one more surface, not two.
    const second = roomy.createSurface({ surfaceId: "t", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } });
    expect(() => roomy.createSurface({ surfaceId: "u", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } })).toThrow(BudgetError);
    other.dispose();
    second.dispose();
  });
});
