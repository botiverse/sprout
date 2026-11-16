import { describe, expect, it } from "vitest";
import { BudgetError, prepare, quickjsRuntime } from "../src/index";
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
    expect(surface.capabilities()).toEqual({ sharedState: true, reply: true, openLink: true, timers: true, reducedMotion: true, useAction: false, actionResults: false, modules: false, teleport: false });
    const first = surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  const save = useAction("save");\n  return <Text>x</Text>;\n}\n` });
    // The three that were asked for and do not exist (reducedMotion does, since step 7), then the program's own use of one.
    expect(first.diagnostics.filter((d) => d.phase === "engine").map((d) => d.code)).toEqual(["UNSUPPORTED_CAPABILITY", "UNSUPPORTED_CAPABILITY", "UNSUPPORTED_CAPABILITY"]);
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

describe("the guest runtime's identity", () => {
  it("prepare() says which guest runtime its surfaces run on: the canonical asset's version, digest and ABI", async () => {
    const { GUEST_RUNTIME_INFO, GUEST_RUNTIME_SOURCE } = await import("@genui/runtime");
    const real = await prepare();
    expect(real.guestRuntime).toEqual({ guestRuntimeVersion: GUEST_RUNTIME_INFO.guestRuntimeVersion, sha256: GUEST_RUNTIME_INFO.sha256, abiVersion: GUEST_RUNTIME_INFO.abiVersion, digestVerified: true });
    // The digest is of the script the guests evaluate, not a label.
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(GUEST_RUNTIME_SOURCE));
    expect(Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")).toBe(real.guestRuntime!.sha256);
    expect(real.guestRuntime!.guestRuntimeVersion.endsWith(`+${real.guestRuntime!.sha256.slice(0, 12)}`)).toBe(true);
    // An injected factory that does not say which script it runs: null, not the default's identity.
    const factory = await quickjsRuntime();
    const injected = await prepare({ runtime: { engine: "other", isolated: true, createGuest: factory.createGuest } });
    expect(injected.guestRuntime).toBeNull();
    // With a budget (a wrapped factory) the identity is still the real one.
    expect((await prepare({ budget: { maxGuests: 4 } })).guestRuntime).toEqual(real.guestRuntime);
  });
});

describe("a surface whose host has no adapter for an effect (ruling 15(8))", () => {
  const MIXED = `export default function A() {
  const [n, setN] = useSharedState("n", 0);
  const [k, setK] = useState(0);
  return <Stack><Text>n {n} k {k} </Text><Button onClick={() => setN(n + 1)}>+</Button><Button onClick={() => setK(k + 1)}>local</Button><Button onClick={() => raft.reply("hi")}>say</Button><Button onClick={() => raft.openLink("https://example.com/")}>go</Button></Stack>;
}
`;
  it("no state adapter: no initState, a write is UNSUPPORTED_CAPABILITY and taken back, nothing is pending; local state works", async () => {
    const prepared = await prepare();
    const surface = prepared.createSurface({ surfaceId: "s", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 }, adapters: { state: false, action: false, navigation: false } });
    expect(surface.capabilities()).toMatchObject({ sharedState: false, reply: false, openLink: false, timers: true });
    const first = surface.setSource({ revision: 1, finished: true, source: MIXED });
    expect(first).toMatchObject({ status: "ready", inert: false, effects: [] });
    expect(first.diagnostics).toMatchObject([{ code: "UNSUPPORTED_CAPABILITY", phase: "state" }]);
    expect(first.diagnostics[0]!.message).toContain("useSharedState (n) is not saved or shared");
    const local = click(surface, "local");
    expect([local.effects, codes(local), allText(surface.current()!.tree)]).toEqual([[], [], "n 0 k 1 +localsaygo"]);
    const write = click(surface, "+");
    expect([write.effects, codes(write), allText(surface.current()!.tree)]).toEqual([[], ["UNSUPPORTED_CAPABILITY"], "n 0 k 1 +localsaygo"]);
    expect(write.diagnostics[0]).toMatchObject({ phase: "state" });
    expect(surface.pendingOperations()).toEqual([]);
    const say = click(surface, "say");
    expect([say.effects, codes(say), say.diagnostics[0]!.phase]).toEqual([[], ["UNSUPPORTED_CAPABILITY"], "action"]);
    const go = click(surface, "go");
    expect([go.effects, codes(go)]).toEqual([[], ["UNSUPPORTED_CAPABILITY"]]);
    surface.dispose();
  });

  it("each adapter is its own: with state only, writes leave and actions do not; the default (a caller that takes the effects) is unchanged", async () => {
    const prepared = await prepare();
    const some = prepared.createSurface({ surfaceId: "s", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 }, adapters: { state: true, action: false } });
    expect(some.setSource({ revision: 1, finished: true, source: MIXED }).effects.map((e) => e.type)).toEqual(["initState"]);
    expect(click(some, "+").effects.map((e) => e.type)).toEqual(["proposeState"]);
    expect(codes(click(some, "say"))).toEqual(["UNSUPPORTED_CAPABILITY"]);
    expect(click(some, "go").effects.map((e) => e.type)).toEqual(["navigate"]);
    some.dispose();
    const all = prepared.createSurface({ surfaceId: "t", catalog: PROTOTYPE_CATALOG, host: { now: () => 0 } });
    all.setSource({ revision: 1, finished: true, source: MIXED });
    expect(click(all, "say").effects.map((e) => e.type)).toEqual(["emitAction"]);
    expect(all.capabilities()).toMatchObject({ sharedState: true, reply: true, openLink: true });
    all.dispose();
  });
});
