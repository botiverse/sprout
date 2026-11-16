import { beforeAll, describe, expect, it } from "vitest";
import { prepare } from "@genui/session";
import type { Prepared, StateReceipt } from "@genui/session";
import { SproutSurface, createEphemeralState, eventFields, toHandlerArgs } from "../src/index";
import type { SproutHostAdapters } from "../src/index";
import { TEST_CATALOG, TEST_COMPONENTS, composition, frame, mount, recorder, text, typeInto } from "./helpers";

let prepared: Prepared;
beforeAll(async () => {
  prepared = await prepare();
});

/** A field whose value is shared state: the guest's value can change from outside. */
const FIELD = `export default function A() {
  const [v, setV] = useSharedState("v", "");
  return <Stack><Input label="name" value={v} onChange={(e) => setV(e.target.value)} /><Text>[{v}]</Text></Stack>;
}
`;
const OPEN_FIELD = `export default function A() {
  const [v, setV] = useState("");
  const [n, setN] = useState(0);
  return <div><input id="f" value={v} onChange={(e) => { setV(e.target.value.toUpperCase()); setN(n + 1); }} /><textarea value={v} onChange={(e) => setV(e.target.value)} /><p>[{v}] changes {n}</p></div>;
}
`;

/** A host state the test writes to from outside (someone else's save). */
function remoteState() {
  let listener: ((receipt: StateReceipt) => void) | null = null;
  let revision = 0;
  let state: Record<string, string> = {};
  const host: SproutHostAdapters = {
    proposeState(effect, reply) {
      if (effect.type === "initState") {
        if (revision === 0) {
          revision = 1;
          state = effect.defaults as Record<string, string>;
        }
        reply({ type: "snapshot", revision, state });
        return;
      }
      for (const operation of effect.operations) state = { ...state, [operation.key]: operation.value as string };
      reply({ type: "accepted", operationId: effect.operationId, revision: ++revision, state });
    },
    subscribeState(_surfaceId, onReceipt) {
      listener = onReceipt;
      return () => {
        listener = null;
      };
    },
  };
  return {
    host,
    /** Someone else saved. */
    push(next: Record<string, string>) {
      state = next;
      listener?.({ type: "snapshot", revision: ++revision, state });
    },
    subscribed: () => listener !== null,
  };
}

describe("text fields", () => {
  it("typing reaches the guest and the field shows the guest's value in the same task", () => {
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={FIELD} host={createEphemeralState()} />);
    const field = m.container.querySelector("input")!;
    typeInto(field, "ab");
    expect(text(m.container)).toBe("[ab]");
    expect(field.value).toBe("ab");
    expect(m.container.querySelector("input")).toBe(field);
    m.unmount();
  });

  it("the input-method rule: during a composition the native text is kept, the guest is not told, a remote update does not overwrite it; compositionend sends the value once", () => {
    const remote = remoteState();
    const seen = recorder();
    const m = mount(<SproutSurface sourceRevision="local" engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={FIELD} host={remote.host} onResult={seen.onResult} />);
    const field = m.container.querySelector("input")!;
    typeInto(field, "a");
    expect(text(m.container)).toBe("[a]");
    const dispatched = () => seen.kinds().filter((k) => k === "dispatch").length;
    const before = dispatched();

    composition(field, "compositionstart");
    typeInto(field, "aに");
    typeInto(field, "aにほ");
    // The half-composed text is in the field and nowhere else.
    expect(field.value).toBe("aにほ");
    expect(text(m.container)).toBe("[a]");
    expect(dispatched()).toBe(before);

    // Someone else saves another value while the composition is open.
    remote.push({ v: "REMOTE" });
    expect(text(m.container)).toBe("[REMOTE]");
    expect(field.value).toBe("aにほ");
    typeInto(field, "aにほん");
    expect(field.value).toBe("aにほん");
    expect(dispatched()).toBe(before);

    typeInto(field, "a日本");
    composition(field, "compositionend", "日本");
    // One change, with the composed value; from here on the guest's value is the field's.
    expect(dispatched()).toBe(before + 1);
    expect(text(m.container)).toBe("[a日本]");
    expect(field.value).toBe("a日本");
    // A browser that fires one more input event with the same value after compositionend
    // does not make a second change.
    field.dispatchEvent(new Event("input", { bubbles: true }));
    expect(dispatched()).toBe(before + 1);
    // And remote updates apply again.
    remote.push({ v: "later" });
    expect(field.value).toBe("later");
    typeInto(field, "later!");
    expect(text(m.container)).toBe("[later!]");
    m.unmount();
    expect(remote.subscribed()).toBe(false);
  });

  it("a field that is unmounted mid-composition sends nothing", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={FIELD} onResult={seen.onResult} />);
    const field = m.container.querySelector("input")!;
    composition(field, "compositionstart");
    typeInto(field, "にほ");
    const calls = seen.results.length;
    m.unmount();
    expect(seen.results.length).toBe(calls);
    expect(seen.kinds()).not.toContain("dispatch");
  });

  it("web-open <input> and <textarea> are under the same rule, and get the bounded $event", () => {
    const seen = recorder();
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} profile="web-open/1" source={OPEN_FIELD} onResult={seen.onResult} />);
    const field = m.container.querySelector("input")!;
    const area = m.container.querySelector("textarea")!;
    typeInto(field, "ab");
    // The guest upper-cases: the controlled field shows the guest's value at once.
    expect(field.value).toBe("AB");
    expect(m.container.querySelector("p")!.textContent).toBe("[AB] changes 1");
    composition(field, "compositionstart");
    typeInto(field, "ABか");
    expect(field.value).toBe("ABか");
    expect(field.hasAttribute("data-sprout-composing")).toBe(true);
    expect(m.container.querySelector("p")!.textContent).toBe("[AB] changes 1");
    // The other field changes the same state meanwhile: the composing field keeps its text.
    typeInto(area, "other");
    expect(m.container.querySelector("p")!.textContent).toBe("[other] changes 1");
    expect(field.value).toBe("ABか");
    typeInto(field, "AB漢");
    composition(field, "compositionend", "漢");
    expect(m.container.querySelector("p")!.textContent).toBe("[AB漢] changes 2");
    expect(field.value).toBe("AB漢");
    expect(field.hasAttribute("data-sprout-composing")).toBe(false);
    expect(area.value).toBe("AB漢");
    m.unmount();
  });
});

describe("the $event payload", () => {
  it("has the fields of the event's kind only, nothing that is a node, and nothing cut", () => {
    const target = document.createElement("input");
    target.value = "x".repeat(5000);
    const event = {
      type: "keydown",
      target,
      nativeEvent: { key: "Enter", code: "Enter", clientX: 3, clientY: Number.NaN, shiftKey: true, button: "left", view: window, target, isTrusted: true, detail: 2 },
    };
    // A key event: key, code and the modifiers. No pointer position, no value.
    expect(eventFields(event, "key")).toEqual({ type: "keydown", key: "Enter", code: "Enter", shiftKey: true });
    // A pointer event: the finite numbers of the right type (clientY is NaN, button a string: left out).
    expect(eventFields(event, "pointer")).toEqual({ type: "keydown", clientX: 3, shiftKey: true });
    // An input event: the field's whole value. Step 5: it is not cut here; over the
    // limit the session refuses the dispatch as a whole (INVALID_EVENT).
    expect(eventFields(event, "input")).toEqual({ type: "keydown", value: "x".repeat(5000), checked: false });
    expect(eventFields(event, "generic")).toEqual({ type: "keydown" });
  });

  it("a React event a component handed through becomes $event fields of that event's kind; plain values pass", () => {
    const target = document.createElement("input");
    target.type = "checkbox";
    target.checked = true;
    const args = toHandlerArgs([{ type: "change", target, nativeEvent: {} }, true, "a", 3, null, { $event: { value: "v" } }], "input");
    expect(args).toEqual([{ $event: { type: "change", value: "on", checked: true } }, true, "a", 3, null, { $event: { value: "v" } }]);
  });

  it("a text over the limit is not sent, not cut, and stays in the field as an unsent draft", () => {
    const seen = recorder();
    const source = `export default function A() {\n  const [v, setV] = useState("");\n  return <Stack><Input label="f" value={v} onChange={(e) => setV(e.target.value)} /><Text>{v.length}</Text></Stack>;\n}\n`;
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={source} onDiagnostics={seen.onDiagnostics} />);
    const field = m.container.querySelector<HTMLInputElement>("input")!;
    typeInto(field, "abc");
    expect(text(m.container)).toBe("3");
    // The test catalog's Input.value holds 200 code points, so its change event does too
    // (one limit, generated from the controlled prop). 200 are delivered ...
    typeInto(field, "x".repeat(200));
    expect(text(m.container)).toBe("200");
    typeInto(field, "abc");
    // ... 201: the session refuses the whole event; the guest still has "abc".
    const long = "y".repeat(201);
    typeInto(field, long);
    expect(seen.codes("dispatch")).toEqual(["INVALID_EVENT"]);
    expect(text(m.container)).toBe("3");
    // The field keeps every character the person typed, and the frame says why it was not sent.
    expect(m.container.querySelector<HTMLInputElement>("input")!.value).toBe(long);
    expect(frame(m.container).querySelector("[data-sprout-problems]")!.textContent).toContain("longer than 200 characters");
    // Shorter again: delivered, and the draft is the guest's value again.
    typeInto(m.container.querySelector<HTMLInputElement>("input")!, "abcd");
    expect(text(m.container)).toBe("4");
    expect(m.container.querySelector<HTMLInputElement>("input")!.value).toBe("abcd");
    m.unmount();
  });

  it("a controlled value the guest makes too long refuses the whole frame: the old picture is read-only and the field keeps what was typed", () => {
    const seen = recorder();
    // The guest doubles what was typed: 150 characters in, a value of 300 out (the limit is 200).
    const source = `export default function A() {\n  const [v, setV] = useState("");\n  return <Stack><Input label="f" value={v} onChange={(e) => setV(e.target.value + e.target.value)} /><Text>{v.length}</Text></Stack>;\n}\n`;
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={source} onDiagnostics={seen.onDiagnostics} onResult={seen.onResult} />);
    const field = m.container.querySelector<HTMLInputElement>("input")!;
    typeInto(field, "ab");
    expect(text(m.container)).toBe("4");
    expect(field.value).toBe("abab");
    const typed = "z".repeat(150);
    typeInto(field, typed);
    // The frame with value = 300 characters is refused as a whole, with the field named.
    expect(seen.codes("dispatch")).toEqual(["LIMIT_EXCEEDED"]);
    const last = seen.results.at(-1)!.result;
    expect(last).toMatchObject({ changed: false, inert: true, inertReason: "frame-rejected" });
    expect(last.diagnostics).toMatchObject([{ code: "LIMIT_EXCEEDED", field: "value" }]);
    // The old picture, read-only ...
    expect(text(m.container)).toBe("4");
    expect(frame(m.container).getAttribute("data-sprout-inert")).toBe("frame-rejected");
    expect(frame(m.container).querySelector("[data-sprout-problems]")!.textContent).toContain('the controlled value "value" is 300 characters, the limit is 200');
    // ... and the native field still holds every character that was typed: not the old
    // value "abab", not a cut text, and no uncontrolled field.
    const now = m.container.querySelector<HTMLInputElement>("input")!;
    expect(now).toBe(field);
    expect(now.value).toBe(typed);
    expect(now.hasAttribute("data-unsent")).toBe(true);
    m.unmount();
  });

  it("a component event with a plain argument (onCheckedChange(true)) and one that hands the DOM event through", () => {
    const source = `export default function A() {\n  const [on, setOn] = useState(false);\n  const [kind, setKind] = useState("-");\n  return <Stack><Checkbox checked={on} onCheckedChange={(c) => setOn(c === true)} /><Button onClick={(e) => setKind(String(e && e.type))}>b</Button><Text>{on ? "on" : "off"} {kind}</Text></Stack>;\n}\n`;
    const m = mount(<SproutSurface engine={prepared} surfaceId="s" catalog={TEST_CATALOG} components={TEST_COMPONENTS} source={source} />);
    const box = m.container.querySelector<HTMLInputElement>("input[type=checkbox]")!;
    box.click();
    expect(text(m.container)).toBe("bon -");
    expect(box.checked).toBe(true);
    m.container.querySelector("button")!.click();
    expect(text(m.container)).toBe("bon click");
    m.unmount();
  });
});
