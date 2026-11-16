// Ruling 7: a preview whose newest text draws nothing keeps the earlier picture, marked
// as an OLD preview (never as the current frame, never as a committed empty one); when
// the guest's handler table is no longer that picture's, the picture is read-only.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared } from "../src/index";
import { allText, button, click, codes, eventOf, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const FIRST = `export default function A() {\n  const [n, setN] = useState(0);\n  return <Stack><Button onClick={() => setN(n + 1)}>add {n}</Button></Stack>;\n}\n`;
// The stream goes on with another root whose return has not arrived: its completion renders nothing.
const SECOND_OPEN = `export default function B() {\n  const x = 1;\n`;
const SECOND_REST = `  return <Text>b</Text>;\n}\n`;

describe("an empty completion tree after a picture", () => {
  it("the old picture stays, marked stalePreview; its handlers are not the guest's any more, so it is read-only; the next frame ends both", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: FIRST });
    expect(codes(click(surface, "add 0"))).toEqual([]);
    const picture = surface.current()!;
    expect(allText(picture.tree)).toBe("add 1");

    const stale = surface.appendSource({ revision: 1, offset: FIRST.length, text: SECOND_OPEN });
    expect(stale).toMatchObject({ status: "preview", changed: false, frame: null, stalePreview: true, inert: true, inertReason: "stale-preview" });
    expect(stale.diagnostics).toMatchObject([{ code: "EMPTY_TREE", incomplete: true }]);
    // Not an empty frame: the surface still holds the earlier picture.
    expect(surface.current()).toBe(picture);
    // The guest rendered B: handler 0 of the picture is not in its table. The click is refused, not misdelivered.
    const refused = surface.dispatch(eventOf(picture, button(picture.tree, "add 1")));
    expect([codes(refused), refused.changed, refused.stalePreview]).toEqual([["STALE_EVENT"], false, true]);
    expect(allText(surface.current()!.tree)).toBe("add 1");

    const next = surface.appendSource({ revision: 1, offset: FIRST.length + SECOND_OPEN.length, text: SECOND_REST });
    expect(next).toMatchObject({ status: "preview", changed: true, inert: false });
    expect(next.stalePreview).toBeUndefined();
    expect(allText(surface.current()!.tree)).toBe("b");
    expect(surface.finishSource({ revision: 1 })).toMatchObject({ status: "ready", inert: false });
    surface.dispose();
  });

  it("a picture without any handler has nothing to protect: it is marked stale and is not inert", () => {
    const surface = surfaceOf(prepared);
    const plain = `export default function A() {\n  return <Stack><Text>plain</Text></Stack>;\n}\n`;
    surface.appendSource({ revision: 1, offset: 0, text: plain });
    const stale = surface.appendSource({ revision: 1, offset: plain.length, text: SECOND_OPEN });
    expect(stale).toMatchObject({ status: "preview", changed: false, stalePreview: true, inert: false });
    expect(stale.inertReason).toBeUndefined();
    expect(allText(surface.current()!.tree)).toBe("plain");
    surface.dispose();
  });

  it("finish: the mark is a preview's; a failed finish says final-invalid, not stale preview", () => {
    const surface = surfaceOf(prepared);
    surface.appendSource({ revision: 1, offset: 0, text: FIRST });
    surface.appendSource({ revision: 1, offset: FIRST.length, text: SECOND_OPEN });
    const end = surface.finishSource({ revision: 1 });
    expect(end).toMatchObject({ status: "final-invalid", inert: true, inertReason: "final-invalid" });
    expect(end.stalePreview).toBeUndefined();
    surface.dispose();
  });
});

describe("a completion that fails after a picture", () => {
  it("the old picture stays and is marked stale; the guest kept its handler table, so the picture still responds", () => {
    const surface = surfaceOf(prepared);
    const source = `export default function A() {\n  const [n, setN] = useState(0);\n  return <Stack><Button onClick={() => setN(n + 1)}>add {n}</Button>{[1, 2].map((x) => <Text key={x}>{x}</Text>)}</Stack>;\n}\n`;
    const cut = source.indexOf("{[1, 2]");
    surface.appendSource({ revision: 1, offset: 0, text: source.slice(0, cut) });
    expect(allText(surface.current()!.tree)).toBe("add 0");
    // "{[1, 2].map(" is completed to a call without a function: the render throws.
    const failed = surface.appendSource({ revision: 1, offset: cut, text: "{[1, 2].map(" });
    expect(failed).toMatchObject({ status: "preview", changed: false, stalePreview: true, inert: false });
    expect(failed.diagnostics).toMatchObject([{ code: "RUNTIME_ERROR", incomplete: true }]);
    // The table is the picture's: the click is delivered to the handler it was bound to.
    const clicked = click(surface, "add 0");
    expect([codes(clicked), allText(surface.current()!.tree)]).toEqual([[], "add 1"]);
    surface.dispose();
  });
});
