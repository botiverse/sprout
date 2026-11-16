// Ruling 4 in the session: a controlled value that does not fit refuses the whole frame
// (the old picture stays, read-only, with a field diagnostic), and the text a field may
// send has the limit of the value it may be given.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { PROTOTYPE_CATALOG, allText, eventOf, find, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const FIELD = `export default function A() {
  const [v, setV] = useState("");
  const [twice, setTwice] = useState(false);
  return <Stack><Input label="f" value={twice ? v + v : v} onChange={(e) => setV(e.target.value)} /><Button onClick={() => setTwice(true)}>twice</Button><Text>{v.length}</Text></Stack>;
}
`;
const change = (surface: ReturnType<typeof surfaceOf>, value: string) => {
  const frame = surface.current()!;
  return surface.dispatch({ ...eventOf(frame, find(frame.tree, (n) => n.t === "Input")!, "change"), args: [{ $event: { value } }] });
};

describe("a controlled value", () => {
  it("the field's value and its change event share one limit: 4000 code points pass both ways, 4001 neither", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, finished: true, source: FIELD });
    const emoji = String.fromCodePoint(0x1f600);
    const full = change(surface, emoji.repeat(4000));
    expect(full).toMatchObject({ changed: true, inert: false, diagnostics: [] });
    expect((find(surface.current()!.tree, (n) => n.t === "Input")!.p.value as string).length).toBe(8000);
    const over = change(surface, emoji.repeat(4001));
    expect(over).toMatchObject({ changed: false, inert: false });
    expect(over.diagnostics).toMatchObject([{ code: "INVALID_EVENT", phase: "event" }]);
    expect(over.diagnostics[0]!.message).toContain("longer than 4000 characters");
    // The guest was not called: it still holds the 4000.
    expect(allText(surface.current()!.tree)).toBe("twice8000");
    surface.dispose();
  });

  it("a frame whose controlled value is over the limit is refused whole: LIMIT_EXCEEDED with the node and the field, the old picture read-only", () => {
    const surface = surfaceOf(prepared);
    surface.setSource({ revision: 1, finished: true, source: FIELD });
    change(surface, "x".repeat(2500));
    const before = surface.current()!;
    const frame = surface.current()!;
    const result = surface.dispatch(eventOf(frame, find(frame.tree, (n) => n.t === "Button")!));
    expect(result).toMatchObject({ changed: false, frame: null, inert: true, inertReason: "frame-rejected", status: "ready" });
    expect(result.diagnostics).toMatchObject([{ code: "LIMIT_EXCEEDED", phase: "validate", field: "value", nodeId: find(before.tree, (n) => n.t === "Input")!.i }]);
    expect(result.diagnostics[0]!.message).toContain('the controlled value "value" is 5000 characters, the limit is 4000');
    // The picture is the one before: the value was not dropped (no uncontrolled field) and not cut.
    expect(surface.current()).toBe(before);
    expect(find(surface.current()!.tree, (n) => n.t === "Input")!.p.value).toBe("x".repeat(2500));
    // Read-only: an event of it is refused.
    expect(change(surface, "y").diagnostics).toMatchObject([{ code: "STALE_EVENT" }]);
    surface.dispose();
  });

  it("a finished source whose first frame has an illegal controlled value is final-invalid, not an uncontrolled field", () => {
    const surface = surfaceOf(prepared);
    const result = surface.setSource({ revision: 1, finished: true, source: `export default function A() {\n  return <Stack><Checkbox label="c" checked="yes" /><Text>t</Text></Stack>;\n}\n` });
    expect(result.status).toBe("final-invalid");
    expect(result.frame).toBe(null);
    expect(result.diagnostics).toMatchObject([{ code: "INVALID_FRAME", field: "checked" }]);
    surface.dispose();
  });

  it("the catalog used here declares it (the limit is the prop's)", () => {
    expect(PROTOTYPE_CATALOG.components.Input).toMatchObject({ controlledProps: ["value"], props: { value: { kind: "string", max: 4000 } } });
  });
});
