// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as sproutCore from "@sprout-build/core";
import { DARK_THEME, LIGHT_THEME } from "../src/static";
import { SproutView } from "../src/view";
import { AUTHOR, TEST_COMPONENTS, flushMicrotasks } from "./helpers";

let mountNode: HTMLDivElement | null = null;
const originalIO = globalThis.IntersectionObserver;

function makeMount(): { root: ReturnType<typeof createRoot>; el: HTMLDivElement } {
  mountNode = document.createElement("div");
  document.body.appendChild(mountNode);
  return { root: createRoot(mountNode), el: mountNode };
}

beforeAll(async () => {
  await sproutCore.initEngine();
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.IntersectionObserver = originalIO;
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout-build/react view: theme WCAG contrast, live streaming & Multi-CDN prefetch", () => {
  it("ensures LIGHT_THEME and DARK_THEME default tokens meet WCAG AA >= 4.5:1 across bg, bgRaised, and accent fills", () => {
    const parseHex = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
    };
    const lum = (hex: string) => {
      const [r, g, b] = parseHex(hex).map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => {
      const l1 = lum(a);
      const l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    for (const theme of [LIGHT_THEME, DARK_THEME]) {
      for (const surface of [theme.bg, theme.bgRaised]) {
        for (const role of [theme.fg, theme.fgMuted, theme.accent, theme.success, theme.warning, theme.danger]) {
          expect(ratio(role, surface), `${theme.mode} ${role} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      expect(ratio(theme.accentFg, theme.accent), `${theme.mode} accentFg on accent`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps streaming skeleton visible until the first JSX node arrives, then paints progressive frames live", async () => {
    await sproutCore.initEngine();
    const el = document.createElement("div");
    document.body.appendChild(el);
    const root = createRoot(el);

    const chunk1HeaderOnly = `export default function LiveStream() {\n  const [n, setN] = useState(1);`;
    const chunk2FirstNode = `${chunk1HeaderOnly}\n  return (\n    <Card title="Live Streaming">\n      <Text>Step 1`;
    const chunk3MoreNodes = `${chunk2FirstNode}</Text>\n      <Text>Step 2: {n}</Text>\n    </Card>\n  );\n}`;

    try {
      // Phase 1: pre-return function body emits empty root -> skeleton stays visible (no empty box flash)
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk1HeaderOnly}
            streaming
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      expect(el.querySelector("[data-sprout-skeleton]")).not.toBeNull();
      expect(el.querySelector("[data-sprout-root]")).toBeNull();

      // Phase 2: partial JSX arrives -> skeleton replaced immediately by live streamed nodes
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk2FirstNode}
            streaming
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      expect(el.querySelector("[data-sprout-skeleton]")).toBeNull();
      expect(el.textContent).toContain("Live Streaming");
      expect(el.textContent).toContain("Step 1");

      // Phase 3: more JSX streams in -> live DOM grows progressively before streaming ends (after 16ms rAF coalesce)
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk3MoreNodes}
            streaming
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
        await new Promise((r) => setTimeout(r, 30));
      });
      await flushMicrotasks();
      expect(el.textContent).toContain("Step 2: 1");

      // Phase 4: streaming ends -> strict compile keeps rendered UI interactive
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_stream_prog"
            source={chunk3MoreNodes}
            streaming={false}
            components={TEST_COMPONENTS}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      expect(el.textContent).toContain("Live Streaming");
      expect(el.textContent).toContain("Step 2: 1");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });

  it("R18: SproutView automatically prefetches Multi-CDN ESM imports via modulePolicy and re-renders", async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.startsWith("https://esm.sh/tiny-calc@1.0.0")) {
        return new Response("function double(n){return n*2}export{double};export default double;", {
          status: 200,
          headers: { "content-type": "application/javascript; charset=utf-8" },
        });
      }
      return new Response("not found", { status: 404 });
    };
    const modulePolicy = {
      providers: [sproutCore.esmShProvider()],
      fetchImpl: mockFetch,
    };
    const src = `
      import dbl, { double } from "tiny-calc@1.0.0";
      export default function CalcCard() {
        return <Card title="CDN Result"><Text data-testid="cdn-val">{dbl(6)} / {double(9)}</Text></Card>;
      }
    `;
    const { root, el } = makeMount();
    try {
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_r18_cdn"
            source={src}
            components={TEST_COMPONENTS}
            modulePolicy={modulePolicy}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      await flushMicrotasks();
      expect(el.querySelector('[data-testid="cdn-val"]')?.textContent).toBe("12 / 18");
    } finally {
      await act(async () => {
        root.unmount();
      });
      el.remove();
    }
  });
});
