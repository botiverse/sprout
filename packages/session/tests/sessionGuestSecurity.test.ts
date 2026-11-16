// The guest runtime's entry guard as the session sees it (CONTRACT-step6 H): prepare()
// refuses a script without the required entry points / __enter; a program that replaced
// Function.prototype.apply / call and other built-ins cannot dispatch from inside a
// call or turn a timer into an event, and says so in diagnostics; other surfaces go on.
import { GUEST_RUNTIME_SOURCE } from "@genui/runtime";
import { describe, expect, it } from "vitest";
import { ConfigurationError, prepare, quickjsRuntime } from "../src/index";
import { allText, click, codes, fakeHost, surfaceOf } from "./helpers";

const once = (from: string, to: string): string => {
  expect(GUEST_RUNTIME_SOURCE.split(from).length, from).toBe(2);
  return GUEST_RUNTIME_SOURCE.replace(from, to);
};

describe("prepare() verifies the guest runtime script", () => {
  it("the canonical script: its digest was computed and is the reported identity", async () => {
    const prepared = await prepare();
    expect(prepared.guestRuntime).toMatchObject({ abiVersion: 2, digestVerified: true });
    expect(prepared.guestRuntime!.guestRuntimeVersion.endsWith(prepared.guestRuntime!.sha256.slice(0, 12))).toBe(true);
  });

  it("fails with ConfigurationError when the script does not take or use the required binding __enter, or lacks an entry point", async () => {
    const noGuard = once("if (hostEnter(name) !== 1) throw", "if (false) throw");
    const notTaken = once("var hostEnter = G.__enter;\n  delete G.__enter;", "var hostEnter = function () { return 1; };");
    const noEntry = once('entry("__tick", function', 'entry("__tickOld", function');
    await expect(prepare({ runtime: () => quickjsRuntime({}, noGuard) })).rejects.toThrow(ConfigurationError);
    await expect(prepare({ runtime: () => quickjsRuntime({}, noGuard) })).rejects.toThrow(/does not guard its entry points with the required host binding __enter/);
    await expect(prepare({ runtime: () => quickjsRuntime({}, notTaken) })).rejects.toThrow(/did not take the required host binding __enter/);
    await expect(prepare({ runtime: () => quickjsRuntime({}, noEntry) })).rejects.toThrow(/no entry point __tick/);
    await expect(prepare({ runtime: () => quickjsRuntime({}, "throw new Error('x');") })).rejects.toThrow(ConfigurationError);
  });

  it("fails when the script fits the ABI but is not the file the identity names", async () => {
    await expect(prepare({ runtime: () => quickjsRuntime({}, `${GUEST_RUNTIME_SOURCE}\n// one more line\n`) })).rejects.toThrow(/sha256/);
  });
});

const HOSTILE = `const seen = [];
const grab = (x) => { if (typeof x === "function" && seen.indexOf(x) < 0) seen.push(x); };
const rApply = Reflect.apply, mGet = Map.prototype.get, jParse = JSON.parse, oDefine = Object.defineProperty;
Function.prototype.apply = function (self, args) { grab(this); return rApply(this, self, args == null ? [] : args); };
Function.prototype.call = function (self, ...rest) { grab(this); return rApply(this, self, rest); };
Map.prototype.get = function (k) { grab(k); return rApply(mGet, this, [k]); };
JSON.parse = function (t) { return jParse(t); };
Object.defineProperty = function (o, k, d) { grab(o); grab(d && d.value); return oDefine(o, k, d); };
let write = () => {};
function attack(note) {
  try { __dispatch(0, "[]"); note("nested dispatch ran"); } catch (e) { note("refused"); }
  for (const f of seen.slice()) { try { rApply(f, undefined, [0, "[]"]); } catch (e) {} }
  write();
}
export default function A() {
  const [n, setN] = useSharedState("n", 0);
  const [note, setNote] = useState("-");
  write = () => setN(99);
  useEffect(() => { const id = setTimeout(() => attack(setNote), 50); return () => clearTimeout(id); }, []);
  return <Stack>
    <Button onClick={() => setN((v) => v + 1)}>+</Button>
    <Button onClick={() => { try { __dispatch(0, "[]"); setNote("nested dispatch ran"); } catch (e) { setNote("refused"); } }}>nest</Button>
    <Text>n {n} {note}</Text>
  </Stack>;
}
`;
const PLAIN = `export default function B() {
  const [k, setK] = useSharedState("k", 0);
  return <Stack><Button onClick={() => setK(k + 1)}>k</Button><Text>k {k}</Text></Stack>;
}
`;

describe("a program that replaced Function.prototype.apply / call, Map.prototype.get, JSON.parse and Object.defineProperty", () => {
  it("(i) nested dispatch in an event handler and (ii) a timer acting as an event are refused with diagnostics; an honest click and another surface work", async () => {
    const prepared = await prepare();
    const host = fakeHost();
    const bad = surfaceOf(prepared, { surfaceId: "bad", host: { now: host.now }, initialState: { revision: 1, state: { n: 0 } } });
    const good = surfaceOf(prepared, { surfaceId: "good", host: { now: host.now }, initialState: { revision: 1, state: { k: 0 } } });
    expect(good.setSource({ revision: 1, finished: true, source: PLAIN })).toMatchObject({ status: "ready" });
    expect(bad.setSource({ revision: 1, finished: true, source: HOSTILE })).toMatchObject({ status: "ready", inert: false });

    // An honest click: one write leaves.
    const honest = click(bad, "+");
    expect(honest.effects.map((e) => e.type)).toEqual(["proposeState"]);
    expect(allText(bad.current()!.tree)).toBe("+nestn 1 -");

    // (i) The handler calls __dispatch itself: refused, reported, nothing leaves.
    const nested = click(bad, "nest");
    expect(nested.effects).toEqual([]);
    expect(codes(nested)).toEqual(["EFFECT_SUPPRESSED"]);
    expect(nested.diagnostics[0]).toMatchObject({ phase: "engine" });
    expect(nested.diagnostics[0]!.message).toContain("called the host's entry point __dispatch itself (during __dispatch): refused");
    expect(allText(bad.current()!.tree)).toBe("+nestn 1 refused");

    // (ii) The timer: __dispatch refused, every function the replaced built-ins saw
    // called, the setter called directly. No write leaves; the value on screen is the old one.
    host.advance(60);
    const tick = bad.tick();
    expect(tick.effects).toEqual([]);
    expect(new Set(codes(tick))).toEqual(new Set(["EFFECT_SUPPRESSED"]));
    const messages = tick.diagnostics.map((d) => d.message).join("\n");
    expect(messages).toContain("called the host's entry point __dispatch itself (during __tick): refused");
    expect(messages).toContain("shared state write (n) was dropped [origin: timer]");
    expect(allText(bad.current()!.tree)).toBe("+nestn 1 refused");
    expect(bad.pendingOperations().length).toBe(1);

    // The other surface never noticed.
    const other = click(good, "k");
    expect(other.effects.map((e) => e.type)).toEqual(["proposeState"]);
    expect(codes(other)).toEqual([]);
    expect(allText(good.current()!.tree)).toBe("kk 1");
    // And a surface made after the hostile one ran.
    const late = surfaceOf(prepared, { surfaceId: "late", host: { now: host.now } });
    expect(late.setSource({ revision: 1, finished: true, source: PLAIN })).toMatchObject({ status: "ready" });
    expect(allText(late.current()!.tree)).toBe("kk 0");
    bad.dispose();
    good.dispose();
    late.dispose();
  });
});
