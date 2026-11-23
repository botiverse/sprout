import { describe, expect, it } from "vitest";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { VElement, VNode } from "@genui/protocol";
import { ReadOnlyTree, SproutTree, renderReadOnlyTree, useSproutSurface } from "../src/tree";
import type { DispatchPayload, RendererMap } from "../src/tree";

function mount(ui: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  flushSync(() => root.render(ui));
  return {
    container,
    render: (next: ReactNode) => flushSync(() => root.render(next)),
    unmount() {
      flushSync(() => root.unmount());
      container.remove();
    },
  };
}

const Button = ({ label, disabled, onClick, children }: { label?: string; disabled?: boolean; onClick?: () => void; children?: ReactNode }) => {
  const surface = useSproutSurface();
  return (
    <button type="button" disabled={disabled || surface?.readOnly} onClick={surface?.readOnly ? undefined : () => onClick?.()}>
      {label ?? children}
    </button>
  );
};

const Link = ({ href, onClick, children }: { href?: string; onClick?: () => void; children?: ReactNode }) => {
  const surface = useSproutSurface();
  const lp = surface ? surface.linkProps(href, "_blank") : { href };
  return (
    <a {...lp} onClick={surface?.readOnly ? undefined : onClick}>
      {children}
    </a>
  );
};

const COMPONENTS: RendererMap = { Button, Link };

describe("@genui/renderer-react/tree", () => {
  it("SproutTree renders pure genui.tree/1 nodes, dispatches clicks, and gates links without QuickJS", () => {
    const dispatched: Array<{ id: string; name: string; payload: DispatchPayload }> = [];
    const opened: string[] = [];
    const tree: VNode[] = [
      {
        i: "/n:0",
        g: "p",
        t: "div",
        p: { style: { flexDirection: "column", gap: 8 } },
        e: {},
        c: [
          { i: "/n:0/0", g: "c", t: "Button", p: { label: "Approve" }, e: { click: { h: 0, e: 1 } }, c: [] },
          { i: "/n:0/1", g: "c", t: "Link", p: { href: "https://raft.build/docs" }, e: {}, c: ["Docs"] },
        ],
      },
    ];
    const m = mount(
      <SproutTree
        surfaceId="action-card-1"
        tree={tree}
        components={COMPONENTS}
        dispatch={(node: VElement, name: string, payload: DispatchPayload) => {
          dispatched.push({ id: node.i, name, payload });
          return true;
        }}
        openLink={(url) => void opened.push(url)}
      />,
    );
    const btn = m.container.querySelector("button")!;
    expect(btn.disabled).toBe(false);
    btn.click();
    expect(dispatched).toEqual([{ id: "/n:0/0", name: "click", payload: { args: [] } }]);

    const a = m.container.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("https://raft.build/docs");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    a.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(opened).toEqual(["https://raft.build/docs"]);
    m.unmount();
  });

  it("ReadOnlyTree and renderReadOnlyTree strip events, links, interactive controls, and remote fetches", () => {
    const tree: VNode[] = [
      {
        i: "/n:0",
        g: "p",
        t: "div",
        p: {},
        e: { click: { h: 0, e: 1 } },
        c: [
          { i: "/n:0/0", g: "c", t: "Button", p: { label: "Approve" }, e: { click: { h: 1, e: 1 } }, c: [] },
          { i: "/n:0/1", g: "c", t: "Link", p: { href: "https://example.com/secret" }, e: { click: { h: 2, e: 1 } }, c: ["External"] },
          { i: "/n:0/2", g: "h", t: "a", p: { href: "https://example.com/raw", target: "_blank" }, e: { click: { h: 3, e: 1 } }, c: ["Raw link"] },
          { i: "/n:0/3", g: "h", t: "img", p: { src: "https://evil.example/pixel.png", alt: "Chart snapshot" }, e: {}, c: [] },
          { i: "/n:0/4", g: "h", t: "input", p: { type: "text", value: "hello" }, e: { change: { h: 4, e: 1 } }, c: [] },
          { i: "/n:0/5", g: "h", t: "button", p: {}, e: { click: { h: 5, e: 1 } }, c: ["Raw button"] },
        ],
      },
    ];

    const m = mount(<ReadOnlyTree surfaceId="frozen-card" profile="web-open/1" tree={tree} components={COMPONENTS} />);
    const root = m.container.querySelector<HTMLElement>("[data-sprout-tree]")!;
    expect(root.hasAttribute("data-sprout-readonly")).toBe(true);
    expect(root.hasAttribute("inert")).toBe(true);
    expect(root.getAttribute("aria-disabled")).toBe("true");

    // Portable div click activation must NOT be wired.
    const box = m.container.querySelector<HTMLElement>("[data-sprout-box]")!;
    expect(box.getAttribute("role")).toBeNull();
    expect(box.hasAttribute("tabindex")).toBe(false);

    // Catalog and raw buttons must be disabled.
    const buttons = [...m.container.querySelectorAll("button")];
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) expect(btn.disabled).toBe(true);

    // Links must NOT have href or target anywhere in the DOM.
    const anchors = [...m.container.querySelectorAll("a")];
    expect(anchors).toHaveLength(2);
    for (const a of anchors) {
      expect(a.hasAttribute("href")).toBe(false);
      expect(a.hasAttribute("target")).toBe(false);
      expect(a.hasAttribute("data-sprout-link-held")).toBe(true);
    }
    expect(m.container.innerHTML).not.toContain("example.com");

    // Remote <img> must NOT exist in the DOM (replaced with non-fetching alt fallback).
    expect(m.container.querySelector("img")).toBeNull();
    expect(m.container.innerHTML).not.toContain("evil.example");
    expect(m.container.querySelector("[data-sprout-readonly-media]")!.textContent).toBe("Chart snapshot");

    // Raw <input> must be disabled & readOnly.
    const input = m.container.querySelector("input")!;
    expect(input.disabled).toBe(true);
    expect(input.readOnly).toBe(true);

    m.unmount();

    // Also verify functional helper `renderReadOnlyTree` produces identical non-fetching output.
    const m2 = mount(<div>{renderReadOnlyTree(tree, { components: COMPONENTS, profile: "web-open/1" })}</div>);
    expect(m2.container.querySelector("img")).toBeNull();
    expect(m2.container.innerHTML).not.toContain("example.com");
    expect(m2.container.innerHTML).not.toContain("evil.example");
    m2.unmount();
  });
});
