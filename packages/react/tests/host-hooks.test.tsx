// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as sproutCore from "@sprout-build/core";
import { SproutStaticView } from "../src/static";
import {
  SproutView,
  findSproutElement,
  findSproutNode,
  fromDomId,
  getSproutAuthorId,
  getSproutNodeId,
  toDomId,
} from "../src/view";
import { AUTHOR, TEST_COMPONENTS, createDomMount, flushMicrotasks } from "./helpers";

const mounts: Array<{ root: ReturnType<typeof createDomMount>["root"]; el: HTMLDivElement }> = [];

function mount() {
  const m = createDomMount();
  mounts.push(m);
  return m;
}

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(async () => {
  for (const m of mounts.splice(0)) {
    await act(async () => m.root.unmount());
    m.el.remove();
  }
});

describe("@sprout-build/react host hooks", () => {
  it("framed={false} renders only the themed, contained content box (no frame chrome)", async () => {
    const src = `export default function App() { return <div><h2>Hi</h2><p>Body</p></div>; }`;
    const { root, el } = mount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_unframed"
          source={src}
          actor={AUTHOR}
          components={TEST_COMPONENTS}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          theme="dark"
          label="Should not render"
          framed={false}
        />,
      );
    });
    await flushMicrotasks();

    expect(el.querySelector("[data-sprout-frame]")).toBeNull();
    expect(el.querySelector("[data-sprout-frame-label]")).toBeNull();
    expect(el.querySelector("[data-sprout-body]")).toBeNull();
    expect(el.textContent).not.toContain("Should not render");
    const box = el.querySelector("[data-sprout-unframed]") as HTMLElement;
    expect(box).not.toBeNull();
    expect(box.style.getPropertyValue("--sprout-bg")).toBe("#0f172a");
    const content = box.querySelector(":scope > [data-sprout-content]") as HTMLElement;
    expect(content.style.contain).toBe("layout style paint");
    expect(content.querySelector("[data-sprout-root] h2")?.textContent).toBe("Hi");

    // Default stays framed.
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_unframed"
          source={src}
          actor={AUTHOR}
          components={TEST_COMPONENTS}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          label="Card"
        />,
      );
    });
    await flushMicrotasks();
    expect(el.querySelector("[data-sprout-frame] [data-sprout-frame-label]")?.textContent).toContain("Card");
    expect(el.querySelector("[data-sprout-unframed]")).toBeNull();
  });

  it("nodeIds writes stable VNode ids to the DOM and resolves them back", async () => {
    const src = (order: string[]) => `
      const ITEMS = ${JSON.stringify(order)};
      export default function App() {
        return (
          <ul>
            {ITEMS.map((k) => <li key={k}><b>{k}</b></li>)}
          </ul>
        );
      }
    `;
    const { root, el } = mount();
    const render = async (order: string[], nodeIds: boolean) => {
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_nodes"
            source={src(order)}
            actor={AUTHOR}
            components={TEST_COMPONENTS}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
            nodeIds={nodeIds}
          />,
        );
      });
      await flushMicrotasks();
    };

    await render(["a", "b", "c"], false);
    expect(el.querySelector("[data-sprout-node]")).toBeNull();

    await render(["a", "b", "c"], true);
    const items = [...el.querySelectorAll("li")];
    expect(items).toHaveLength(3);
    const ids = items.map((li) => li.getAttribute("data-sprout-node"));
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z_][A-Za-z0-9_:-]*$/);
    const bId = ids[1]!;
    expect(findSproutNode(el, bId)?.textContent).toBe("b");
    expect(bId).toContain("k_b");
    expect(getSproutNodeId(items[1]!)).toBe(bId);
    expect(getSproutNodeId(items[1]!.querySelector("b"))).toBe(items[1]!.querySelector("b")!.getAttribute("data-sprout-node"));
    expect(getSproutNodeId(document.body)).toBeNull();
    expect(findSproutNode(el, "nope")).toBeNull();

    // Reordering keyed items keeps each item's id (anchors survive author reorders).
    await render(["c", "b", "a"], true);
    expect(findSproutNode(el, bId)?.textContent).toBe("b");
    expect(findSproutNode(el, ids[0]!)?.textContent).toBe("a");
    expect(el.querySelector("li")?.textContent).toBe("c");
  });

  it("SproutStaticView nodeIds annotates HTML and SVG elements but not host components", async () => {
    const { root, el } = mount();
    await act(async () => {
      root.render(
        <SproutStaticView
          nodeIds
          components={TEST_COMPONENTS}
          slowCardMs={0}
          snapshot={{
            protocolVersion: 2,
            stateSeq: 0,
            root: {
              id: "n0",
              tag: "div",
              children: [
                { id: "n0:p", tag: "p", children: ["text"] },
                { id: "n0:svg", tag: "svg", props: { viewBox: "0 0 10 10" }, children: [{ id: "n0:svg:c", tag: "circle", props: { r: 2 } }] },
                { id: "n0:card", tag: "Card", props: { title: "T" } },
              ],
            },
          }}
        />,
      );
    });
    expect(findSproutNode(el, "n0:p")?.tagName).toBe("P");
    expect(findSproutNode(el, "n0:svg:c")?.tagName.toLowerCase()).toBe("circle");
    expect(findSproutNode(el, "n0:card")).toBeNull();
  });

  it("exposes author ids as data-sprout-id with toDomId/fromDomId helpers", async () => {
    const src = `
      export default function App() {
        return (
          <div>
            <label htmlFor="email">Email</label>
            <input id="email" type="text" />
            <section id="intro_1-a"><a href="#intro_1-a">Top</a></section>
            <svg viewBox="0 0 10 10"><circle id="dot" r="2" /></svg>
            <p>No id</p>
          </div>
        );
      }
    `;
    const { root, el } = mount();
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_author_ids"
          source={src}
          actor={AUTHOR}
          components={TEST_COMPONENTS}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();

    const input = el.querySelector("input")!;
    expect(input.id).not.toBe("email");
    expect(input.id.endsWith("_email")).toBe(true);
    expect(input.getAttribute("data-sprout-id")).toBe("email");
    expect(getSproutAuthorId(input)).toBe("email");
    expect(el.querySelector("label")!.getAttribute("for")).toBe(input.id);
    expect(findSproutElement(el, "intro_1-a")?.tagName).toBe("SECTION");
    expect(findSproutElement(el, "dot")?.tagName.toLowerCase()).toBe("circle");
    expect(toDomId(el, "email")).toBe(input.id);
    expect(fromDomId(el, input.id)).toBe("email");
    expect(fromDomId(el, "email")).toBeNull();
    expect(toDomId(el, "missing")).toBeNull();
    expect(getSproutAuthorId(el.querySelector("p"))).toBeNull();
  });

  it("strips the snapshot idScope (and legacy spv2_<n>_ prefixes) when rendering static snapshots", async () => {
    const { root, el } = mount();
    const snap = (idScope: string | undefined, rawId: string) => ({
      protocolVersion: 2 as const,
      stateSeq: 0,
      ...(idScope ? { idScope } : {}),
      root: { id: "n0", tag: "div", children: [{ id: "n0:p", tag: "p", props: { id: rawId }, children: ["x"] }] },
    });
    for (const [scope, raw] of [
      ["sc_abc_", "sc_abc_hero"],
      [undefined, "spv2_7_hero"],
      [undefined, "hero"],
    ] as const) {
      await act(async () => {
        root.render(<SproutStaticView slowCardMs={0} snapshot={snap(scope, raw)} />);
      });
      expect(findSproutElement(el, "hero")?.tagName).toBe("P");
    }
  });

  it("hostData feeds live JSON to useHostData() and re-renders in place without recompiling", async () => {
    const src = `
      export default function Board() {
        const data = useHostData();
        const [n, setN] = useState(0);
        return (
          <div>
            <ul>{(data ? data.rows : []).map((r) => <li key={r.id}>{r.label}</li>)}</ul>
            <button data-testid="inc" onClick={() => setN(n + 1)}>n={n}</button>
          </div>
        );
      }
    `;
    const { root, el } = mount();
    const updates: number[] = [];
    const render = async (hostData: unknown) => {
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_host_data"
            source={src}
            actor={AUTHOR}
            components={TEST_COMPONENTS}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
            hostData={hostData}
            onFrame={(f) => updates.push(f.revision)}
          />,
        );
      });
      await flushMicrotasks();
    };
    await render({ rows: [{ id: "a", label: "Alpha" }] });
    expect([...el.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Alpha"]);

    await act(async () => {
      (el.querySelector("button") as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(el.querySelector("button")?.textContent).toBe("n=1");

    await render({ rows: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] });
    expect([...el.querySelectorAll("li")].map((li) => li.textContent)).toEqual(["Alpha", "Beta"]);
    expect(el.querySelector("button")?.textContent).toBe("n=1");

    // A new object with equal JSON does not produce a new frame.
    const before = updates.length;
    await render({ rows: [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }] });
    expect(updates.length).toBe(before);
  });

  it("onHostAction results resolve the guest's await host.invoke() and re-render the card", async () => {
    const src = `
      export default function Ask() {
        const [status, setStatus] = useState("idle");
        return (
          <div>
            <p data-testid="status">{status}</p>
            <button onClick={async () => {
              setStatus("sending");
              const r = await host.invoke("ottie.ask", { text: "why?" });
              setStatus(r.ok ? "sent " + r.value.decisionId : "failed: " + r.error);
            }}>Ask</button>
          </div>
        );
      }
    `;
    const { root, el } = mount();
    const seen: Array<[string, unknown]> = [];
    let respond: (v: unknown) => void = () => {};
    let fail = false;
    await act(async () => {
      root.render(
        <SproutView
          messageId="m_invoke"
          source={src}
          actor={AUTHOR}
          components={TEST_COMPONENTS}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          manifest={{ hostId: "ottie", actions: { "ottie.ask": { description: "ask", maxPerEvent: 1 } } }}
          onHostAction={(action, params) => {
            seen.push([action, params]);
            if (fail) throw new Error("Too many requests");
            return new Promise((r) => (respond = r));
          }}
        />,
      );
    });
    await flushMicrotasks();
    const status = () => el.querySelector("p")?.textContent;
    await act(async () => {
      (el.querySelector("button") as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(seen).toEqual([["ottie.ask", { text: "why?" }]]);
    expect(status()).toBe("sending");
    await act(async () => {
      respond({ decisionId: "d_7" });
    });
    await flushMicrotasks();
    expect(status()).toBe("sent d_7");

    fail = true;
    await act(async () => {
      (el.querySelector("button") as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(status()).toBe("failed: Too many requests");
  });
});
