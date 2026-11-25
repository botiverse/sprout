// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DARK_THEME, LIGHT_THEME, Sprout, initEngine } from "../src/index";
import { SproutTree } from "../src/tree";
import type { SurfaceFrame } from "../src/tree";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(async () => {
  await initEngine();
});

let mountNode: HTMLDivElement | null = null;
afterEach(() => {
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout/react & @sprout/react/tree", () => {
  it("renders interactive <Sprout>, confirms host.chat.send outside sandbox, and switches themes via CSS vars", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);
    const sent: unknown[] = [];
    const src = `
      export default function Demo() {
        const [n, setN] = useState(0);
        return (
          <div style={{ display: "grid", gap: 8 }}>
            <button data-testid="inc" onClick={() => setN(n + 1)}>N={n}</button>
            <button data-testid="send" onClick={() => host.chat.send({ action: "done", data: { n } })}>Submit</button>
          </div>
        );
      }
    `;

    await act(async () => {
      root.render(<Sprout source={src} theme="dark" onSend={(p) => sent.push(p)} />);
    });

    const frameEl = mountNode.querySelector("[data-sprout-frame]") as HTMLElement;
    expect(frameEl.style.getPropertyValue("--sprout-bg")).toBe("#0f172a");
    expect(frameEl.style.getPropertyValue("--sprout-accent-fg")).toBe("#0f172a");
    expect(frameEl.querySelector("style")?.textContent).toContain("::placeholder");

    const incBtn = mountNode.querySelector('[data-testid="inc"]') as HTMLButtonElement;
    expect(incBtn.textContent).toBe("N=0");

    await act(async () => {
      incBtn.click();
    });
    expect(incBtn.textContent).toBe("N=1");

    // Clicking Submit shows host confirmation bar instead of sending immediately
    const sendBtn = mountNode.querySelector('[data-testid="send"]') as HTMLButtonElement;
    await act(async () => {
      sendBtn.click();
    });
    expect(sent).toHaveLength(0);
    const confirmBar = mountNode.querySelector("[data-sprout-confirm]")!;
    expect(confirmBar.textContent).toContain('Submit action "done"');

    const confirmBtn = Array.from(confirmBar.querySelectorAll("button")).find((b) => b.textContent === "Confirm")!;
    await act(async () => {
      confirmBtn.click();
    });
    expect(sent).toEqual([{ action: "done", data: { n: 1 } }]);

    await act(async () => {
      root.unmount();
    });
  });

  it("renders read-only static JSON frames via @sprout/react/tree with disabled controls and zero QuickJS bundle refs", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);
    const frame: SurfaceFrame = {
      revision: 1,
      stats: { nodes: 2, maxDepth: 2 },
      root: [
        {
          id: "/n:0",
          kind: "html",
          tag: "div",
          props: {},
          children: [
            { id: "/n:0/n:0", kind: "html", tag: "button", props: {}, events: { click: 0 }, children: ["Approve"] },
            { id: "/n:0/n:1", kind: "html", tag: "img", props: { src: "https://example.com/a.png", alt: "Chart" }, children: [] },
          ],
        },
      ],
    };

    await act(async () => {
      root.render(<SproutTree frame={frame} readOnly label="Snapshot" />);
    });

    const btn = mountNode.querySelector("button")!;
    expect(btn.disabled).toBe(true);
    expect(mountNode.querySelector("img")).toBeNull();
    expect(mountNode.textContent).toContain("Chart");

    // Verify src/tree.ts and built dist/tree.js have zero QuickJS/compiler references
    const here = dirname(fileURLToPath(import.meta.url));
    const treeSrc = readFileSync(resolve(here, "../src/tree.ts"), "utf8");
    expect(treeSrc).not.toContain("quickjs");
    expect(treeSrc).not.toContain("@sprout/compiler");
    const distTree = resolve(here, "../dist/tree.js");
    if (existsSync(distTree)) {
      const built = readFileSync(distTree, "utf8");
      expect(built).not.toContain("quickjs");
      expect(built).not.toContain("@sprout/compiler");
    }

    await act(async () => {
      root.unmount();
    });
  });

  it("enforces defense-in-depth in @sprout/react/tree against unsanitized stored frames", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);
    const malicious: SurfaceFrame = {
      revision: 1,
      stats: { nodes: 4, maxDepth: 2 },
      root: [
        {
          id: "/n:0",
          kind: "html",
          tag: "div",
          props: {},
          children: [
            { id: "/n:0/n:0", kind: "html", tag: "script", props: {}, children: ["window.__pwned = 1"] },
            { id: "/n:0/n:1", kind: "html", tag: "iframe", props: { srcDoc: "<b>bad</b>" }, children: [] },
            { id: "/n:0/n:2", kind: "html", tag: "a", props: { href: "javascript:alert(1)" }, children: ["Click"] },
          ],
        },
      ],
    };

    await act(async () => {
      root.render(<SproutTree frame={malicious} readOnly={false} />);
    });

    expect(mountNode.querySelector("script")).toBeNull();
    expect(mountNode.querySelector("iframe")).toBeNull();
    const anchor = mountNode.querySelector("a")!;
    expect(anchor.getAttribute("href")).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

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
});
