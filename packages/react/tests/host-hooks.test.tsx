// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as sproutCore from "@sprout-build/core";
import { SproutView } from "../src/view";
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
});
