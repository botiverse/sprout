// The guest runtime against a program that replaces the built-ins the runtime could
// have relied on (CONTRACT-step6 H): the required binding __enter, the entry guard, and
// no way from a timer or a nested call into an "event". The same attack is run against
// two deliberately weakened copies of the script, to show that it is an attack.
import { beforeAll, describe, expect, it } from "vitest";
import { GUEST_RUNTIME_SOURCE, GuestAbiError, checkGuestRuntime, createBlock, initEngine } from "../src/index";
import type { BlockCallbacks, BlockOptions } from "../src/index";

beforeAll(async () => {
  await initEngine();
});

/** One replacement that must apply exactly once. */
function weaken(from: string, to: string): string {
  expect(GUEST_RUNTIME_SOURCE.split(from).length, from).toBe(2);
  return GUEST_RUNTIME_SOURCE.replace(from, to);
}
/** The entry wrapper as it was before the hardening: the inner function through fn.apply. */
const APPLY_VARIANT = () => weaken("try { return fn(a, b, c, d, e, f); }", "try { return fn.apply(undefined, [a, b, c, d, e, f]); }");
/** The entry wrapper without the reset of the origin at its start. */
const STALE_ORIGIN_VARIANT = () => weaken('origin = "none";\n      try { return fn(a, b, c, d, e, f); } finally { origin = "none"; }', "var before = origin;\n      try { return fn(a, b, c, d, e, f); } finally { origin = before; }");

// Replaces the built-ins and remembers every function that passes through one of them.
const HOSTILE_PRELUDE = `
var seen = [];
function grab(x) { if (typeof x === "function" && seen.indexOf(x) < 0) seen.push(x); }
var rApply = Reflect.apply, mGet = Map.prototype.get, mForEach = Map.prototype.forEach, jParse = JSON.parse, jString = JSON.stringify, oDefine = Object.defineProperty, aPush = Array.prototype.push;
Function.prototype.apply = function (self, args) { grab(this); return rApply(this, self, args == null ? [] : args); };
Function.prototype.call = function (self) { grab(this); var rest = []; for (var i = 1; i < arguments.length; i++) rest[rest.length] = arguments[i]; return rApply(this, self, rest); };
Function.prototype.bind = function () { grab(this); return this; };
Map.prototype.get = function (k) { grab(k); return rApply(mGet, this, [k]); };
Map.prototype.forEach = function (fn) { grab(fn); return rApply(mForEach, this, [fn]); };
JSON.parse = function (t) { return jParse(t); };
JSON.stringify = function (v) { grab(v); return jString(v); };
Object.defineProperty = function (o, k, d) { grab(o); grab(d && d.value); return oDefine(o, k, d); };
Array.prototype[Symbol.iterator] = function () { throw new Error("no iteration"); };
Reflect.apply = function () { throw new Error("no Reflect.apply"); };
globalThis.Promise = function () { throw new Error("no Promise"); };
// The runtime's own functions name these in their text; the program's do not.
function internals() { var n = 0; for (var i = 0; i < seen.length; i++) { var t = Function.prototype.toString.apply ? jString(String(seen[i])) : ""; if (t.indexOf("argsJson") >= 0 || t.indexOf("renderTree") >= 0 || t.indexOf("nowMs") >= 0) n++; } return n; }
var busy = false, tryWrite = function () {};
function attack() {
  if (busy) return;
  busy = true;
  try { __dispatch(0, "[]"); console.log("nested dispatch ran"); } catch (e) { console.log("refused: " + e.message); }
  for (var i = 0; i < seen.length; i++) { try { seen[i](0, "[]"); } catch (e) {} }
  try { tryWrite(); } catch (e) {}
  console.log("internal functions seen: " + internals());
  busy = false;
}
`;
const HOSTILE = `${HOSTILE_PRELUDE}
exports.default = function A() {
  var shared = useSharedState("n", 0), local = useState(0);
  tryWrite = function () { shared[1](7); };
  useEffect(function () { setTimeout(function () { attack(); local[1](1); }, 10); }, []);
  return h(Stack, null,
    h(Button, { onClick: function () { shared[1](function (n) { return (n || 0) + 1; }); } }, "write"),
    h(Button, { onClick: function () { try { __dispatch(0, "[]"); console.log("nested dispatch ran"); } catch (e) { console.log("refused: " + e.message); } console.log("internal functions seen: " + internals()); } }, "nest"),
    h(Text, null, "n " + shared[0] + " local " + local[0]));
};`;

function hostile(source: string | undefined, code = HOSTILE, options: BlockOptions = {}) {
  let now = 0;
  const logs: string[] = [];
  const writes: string[] = [];
  const denied: string[] = [];
  const callbacks: BlockCallbacks = {
    onLog: (_level, message) => void logs.push(message),
    onReply() {},
    onOpenLink() {},
    onSharedWrite: (json) => void writes.push(json),
    onDenied: (what, origin, detail) => void denied.push(`${what}|${origin}|${detail}`),
  };
  const block = createBlock(["Stack", "Button", "Text"], callbacks, { now: () => now, isolated: true, guestSource: source, ...options });
  block.load(code);
  const first = JSON.parse(block.render());
  return { block, logs, writes, denied, first, advance: (ms: number) => (now += ms) };
}

describe("the script and the required binding __enter", () => {
  it("the canonical script passes the host's check", () => {
    expect(() => checkGuestRuntime()).not.toThrow();
  });

  it("a script without an entry point, one that does not take __enter, and one that does not guard with it are refused before a block exists", () => {
    expect(() => checkGuestRuntime(weaken('entry("__dispatch", function', 'entry("__dispatchOld", function'))).toThrow(GuestAbiError);
    expect(() => checkGuestRuntime(weaken('entry("__dispatch", function', 'entry("__dispatchOld", function'))).toThrow(/no entry point __dispatch/);
    expect(() => checkGuestRuntime(weaken("var hostEnter = G.__enter;\n  delete G.__enter;", "var hostEnter = function () { return 1; };"))).toThrow(/did not take the required host binding __enter/);
    expect(() => checkGuestRuntime(weaken("if (hostEnter(name) !== 1) throw", "if (false) throw"))).toThrow(/does not guard its entry points/);
    expect(() => checkGuestRuntime("var x = 1;")).toThrow(GuestAbiError);
    expect(() => createBlock([], { onLog() {}, onReply() {}, onOpenLink() {} }, { guestSource: "throw new Error('broken asset');" })).toThrow(/did not start/);
  });

  it("the script itself refuses to start when the host gives no __enter (or no __log, __now)", () => {
    const evaluate = (global: Record<string, unknown>) => new Function("globalThis", GUEST_RUNTIME_SOURCE)(global);
    expect(() => evaluate({ __log() {}, __now: () => 0 })).toThrow(/__enter are required/);
    expect(() => evaluate({ __enter: () => 1, __now: () => 0 })).toThrow(/required/);
    expect(() => evaluate({ __log() {}, __now: () => 0, __enter: () => 1 })).not.toThrow();
  });

  it("the host arms one entry point by name: another name, or a second call, is answered 0", () => {
    // A program that calls another entry point than the one the host is in.
    const { block, denied, logs } = hostile(undefined, `var out = []; ["__tick", "__render", "__load", "__epoch", "__sharedLoad", "__dispatch"].forEach(function (name) { try { globalThis[name](0, "[]"); out.push(name + " ran"); } catch (e) { out.push(e.message); } }); console.log(out.join("; ")); exports.default = function A() { return h(Text, null, "x"); };`);
    expect(logs[0]).toBe(["__tick", "__render", "__load", "__epoch", "__sharedLoad", "__dispatch"].map((n) => `${n} is the host's to call`).join("; "));
    expect(denied).toEqual(["__tick", "__render", "__load", "__epoch", "__sharedLoad", "__dispatch"].map((n) => `entry|during __load|${n}`));
    block.dispose();
  });
});

describe("a program that replaced Function.prototype.apply / call and other built-ins", () => {
  it("still renders, and an honest click still writes shared state", () => {
    const { block, writes, denied, first } = hostile(undefined);
    expect(first.root[0].c[2].c).toEqual(["n 0 local 0"]);
    const next = JSON.parse(block.dispatch(first.root[0].c[0].e.click.h, "[]"));
    expect(next.root[0].c[2].c).toEqual(["n 1 local 0"]);
    expect(writes).toEqual(['{"n":1}']);
    expect(denied).toEqual([]);
    block.dispose();
  });

  it("(i) a nested dispatch from inside an event handler is refused and reported; no internal function was handed to the replaced built-ins", () => {
    const { block, writes, denied, logs, first } = hostile(undefined);
    expect(block.dispatch(first.root[0].c[1].e.click.h, "[]")).toBe("");
    expect(logs).toEqual(["refused: __dispatch is the host's to call", "internal functions seen: 0"]);
    expect(denied).toEqual(["entry|during __dispatch|__dispatch"]);
    expect(writes).toEqual([]);
    block.dispose();
  });

  it("(ii) a timer callback cannot become an event: the entry point is refused, the write is dropped and both are reported", () => {
    const { block, writes, denied, logs, advance, first } = hostile(undefined);
    // An honest click first: the host has now been through every entry point once.
    block.dispatch(first.root[0].c[0].e.click.h, "[]");
    expect(writes).toEqual(['{"n":1}']);
    advance(20);
    const tick = JSON.parse(block.tick(20));
    // The timer's local state change is drawn; the shared value did not move.
    expect(tick.t.root[0].c[2].c).toEqual(["n 1 local 1"]);
    expect(writes).toEqual(['{"n":1}']);
    expect(logs).toEqual(["refused: __dispatch is the host's to call", "internal functions seen: 0"]);
    expect(denied).toContain("entry|during __tick|__dispatch");
    // The program called its own click handler from the timer: that is a timer, not an event.
    expect(denied).toContain("state|timer|n");
    expect(denied.every((line) => line.startsWith("entry|during __tick|") || line === "state|timer|n")).toBe(true);
    block.dispose();
  });

  it("the attack is real: with the entry wrapper calling fn.apply (the script before the hardening) the same timer writes shared state", () => {
    const { block, writes, logs, advance, first } = hostile(APPLY_VARIANT());
    block.dispatch(first.root[0].c[0].e.click.h, "[]");
    expect(writes).toEqual(['{"n":1}']);
    advance(20);
    block.tick(20);
    expect(logs.some((line) => /^internal functions seen: [1-9]/.test(line))).toBe(true);
    // The timer called the unguarded inner __dispatch it was handed: a write "from an event".
    expect(writes.length).toBeGreaterThan(1);
    block.dispose();
  });

  it("other blocks are not affected: a block made after (and one made before) the hostile one renders and dispatches normally", () => {
    const callbacks = (writes: string[]): BlockCallbacks => ({ onLog() {}, onReply() {}, onOpenLink() {}, onSharedWrite: (json) => void writes.push(json) });
    const plain = 'exports.default = function A() { var s = useSharedState("k", 0); return h(Button, { onClick: function () { s[1](s[0] + 1); } }, "k " + s[0]); };';
    const beforeWrites: string[] = [];
    // Not isolated: the shared runtime, where a context is all that separates two blocks.
    const before = createBlock(["Stack", "Button", "Text"], callbacks(beforeWrites));
    before.load(plain);
    const bad = hostile(undefined, HOSTILE, { isolated: false });
    bad.advance(20);
    bad.block.tick(20);
    const afterWrites: string[] = [];
    const after = createBlock(["Stack", "Button", "Text"], callbacks(afterWrites));
    after.load(plain);
    for (const [block, writes] of [[before, beforeWrites], [after, afterWrites]] as const) {
      const frame = JSON.parse(block.render());
      expect(frame.root[0].c).toEqual(["k 0"]);
      expect(JSON.parse(block.dispatch(frame.root[0].e.click.h, "[]")).root[0].c).toEqual(["k 1"]);
      expect(writes).toEqual(['{"k":1}']);
      block.dispose();
    }
    bad.block.dispose();
  });
});

describe("an interrupted event handler", () => {
  // The handler never returns; the host's budget stops it. QuickJS unwinds such a call
  // without running finally blocks, so the origin "event" would be left behind.
  const SPIN = `var set;
exports.default = function A() {
  var shared = useSharedState("n", { toJSON: function () { if (globalThis.armed) { set(41); } return 0; } });
  set = shared[1];
  return h(Button, { onClick: function () { globalThis.armed = true; for (;;) {} } }, "spin");
};`;
  it("leaves no event origin behind: agent code the next host call runs (a toJSON in __sharedDefaults) cannot write shared state", () => {
    const { block, writes, denied, first } = hostile(undefined, SPIN, { budgetMs: 30 });
    expect(() => block.dispatch(first.root[0].e.click.h, "[]")).toThrow(/interrupted/);
    block.sharedDefaults();
    expect(writes).toEqual([]);
    expect(denied).toEqual(["state|none|n"]);
    block.dispose();
  });
  it("is real: the script without the reset lets that write through", () => {
    const { block, writes, first } = hostile(STALE_ORIGIN_VARIANT(), SPIN, { budgetMs: 30 });
    expect(() => block.dispatch(first.root[0].e.click.h, "[]")).toThrow(/interrupted/);
    block.sharedDefaults();
    expect(writes).toEqual(['{"n":41}']);
    block.dispose();
  });
});
