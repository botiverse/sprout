// A program's own `h` and `Fragment` (the finish that "could not be run": compiled JSX
// called a global `h`, and `habits.map((h) => <Row />)` made that the habit). One-shot
// (strict) and streamed in chunks, each must end ready with the same tree.
import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "../src/index";
import type { Prepared, SessionDiagnostic } from "../src/index";
import { allText, feed, shape, surfaceOf } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

const PARAMETER_H = `const items = [{ id: "a", name: "Run" }, { id: "b", name: "Read" }];
export default function Habits() {
  return (
    <Stack>
      <Text>Habits</Text>
      {items.map((h) => <Text key={h.id}>{h.name}</Text>)}
    </Stack>
  );
}
`;
const LOCAL_FRAGMENT = `export default function Page() {
  const Fragment = "a local";
  return (
    <>
      <Text>{Fragment}</Text>
      <><Text>inner</Text></>
    </>
  );
}
`;
const BOTH = `const h = 3;
function Fragment({ children }) {
  return <Stack>{children}</Stack>;
}
export default function Page() {
  const [n, setN] = useState(0);
  const rows = [1, 2].map((h) => <Text key={h}>row {h}</Text>);
  return (
    <>
      <Fragment>{rows}</Fragment>
      <Button onClick={() => setN(n + h)}>plus {n}</Button>
    </>
  );
}
`;
const CASES: [string, string, string][] = [
  ["a parameter named h", PARAMETER_H, "Habits|Run|Read"],
  ["a local variable named Fragment", LOCAL_FRAGMENT, "a local|inner"],
  ["a top-level h, a component named Fragment, a parameter h", BOTH, "row 1|row 2|plus 0"],
];
const flat = (text: string) => text.replace(/\|/g, "");

describe.each(CASES)("%s", (_name, source, text) => {
  it("one-shot (strict): ready, no diagnostic", () => {
    const surface = surfaceOf(prepared);
    const result = surface.setSource({ revision: 1, finished: true, source });
    expect(result).toMatchObject({ status: "ready", inert: false, diagnostics: [] });
    expect(flat(allText(surface.current()!.tree))).toBe(flat(text));
    surface.dispose();
  });

  it.each([1, 5, 17, 64, 4096])("streamed, %i character(s) at a time: the previews fail only as incomplete texts do, the finish is ready with the one-shot tree", (size) => {
    const whole = surfaceOf(prepared);
    whole.setSource({ revision: 1, finished: true, source });
    const expected = shape(whole.current()!.tree);
    whole.dispose();

    const surface = surfaceOf(prepared);
    const results = feed(surface, source, size);
    const seen: SessionDiagnostic[] = results.flatMap((r) => r.diagnostics);
    // Whatever a preview reports is the completion's (a cut text), not the program's.
    expect(seen.filter((d) => d.incomplete !== true)).toEqual([]);
    // The last preview is of the whole text: it already draws everything.
    expect(results[results.length - 1]!.diagnostics).toEqual([]);
    expect(shape(surface.current()!.tree)).toBe(expected);
    const end = surface.finishSource({ revision: 1, length: source.length });
    expect(end).toMatchObject({ status: "ready", inert: false, diagnostics: [] });
    expect(shape(surface.current()!.tree)).toBe(expected);
    surface.dispose();
  });
});
