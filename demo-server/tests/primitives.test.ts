// @vitest-environment jsdom
// The demo's ONE choice of portable primitives version (demo-server/src/wire.ts,
// HOST_PRIMITIVES_VERSION): the renderer draws it, the agent's guide is written for it, and
// the chat page's real block (ChatBlock -> SproutSurface -> the real session, validator
// and QuickJS guest; nothing stubbed) draws a span's opacity with it and reports nothing
// dropped. The engine and renderer are the built packages the page itself imports
// (packages/*/dist), so this file needs them built.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { RAFT_UI_CATALOG, RAFT_UI_RENDERERS } from "@genui/catalog-raft-ui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatBlock } from "../../demo/src/chat/ChatBlock";
import type { ChatBlockProps } from "../../demo/src/chat/ChatBlock";
import { PRIMITIVES } from "../../demo/src/primitives";
import { ServerConnection } from "../../demo/src/serverClient";
import { RENDERER_PRIMITIVES_VERSIONS } from "../../packages/renderer-react/src/portable";
import { systemPrompt } from "../src/systemPrompt";
import type { ChatAgentMessage } from "../src/wire";
import { HOST_PRIMITIVES_VERSION } from "../src/wire";

const fromDemo = createRequire(resolve(import.meta.dirname, "../../demo/src/chat/ChatBlock.tsx"));
const React = fromDemo("react") as { createElement(type: unknown, props: unknown, ...children: unknown[]): unknown };
const { createRoot } = fromDemo("react-dom/client") as { createRoot(container: Element): { render(node: unknown): void; unmount(): void } };

const SPAN_OPACITY = "`span` holds only text and `span`s and takes only the text styles and `opacity`";

describe("one primitives version for the page and for the agent", () => {
  it("the host's choice is /2, the React renderer draws it, and the page's module takes it from the same place", () => {
    expect(HOST_PRIMITIVES_VERSION).toBe("portable-primitives/2");
    expect(RENDERER_PRIMITIVES_VERSIONS).toContain(HOST_PRIMITIVES_VERSION);
    // demo/src/primitives.ts was loaded (it throws when the renderer does not draw the choice).
    expect(PRIMITIVES).toBe(HOST_PRIMITIVES_VERSION);
  });

  it("the system prompt tells the model that a span takes opacity, because the page draws /2; a guide for /1 does not say so", () => {
    const prompt = systemPrompt(RAFT_UI_CATALOG);
    expect(prompt).toContain(SPAN_OPACITY);
    expect(prompt).toMatch(/opacity.{0,40}\(0\.\.1/s);
    const one = systemPrompt(RAFT_UI_CATALOG, "portable/1", "portable-primitives/1");
    expect(one).not.toContain(SPAN_OPACITY);
    expect(one).toContain("`span` holds only text and `span`s and takes only the text styles");
    // The default is the host's choice, not the library's default (/1).
    expect(systemPrompt(RAFT_UI_CATALOG, "portable/1", HOST_PRIMITIVES_VERSION)).toBe(prompt);
    expect(prompt).not.toBe(one);
  });
});

// ---- the real block ------------------------------------------------------------------------

const SOURCE = `export default function A() {
  return <div><span style={{ opacity: 0.5 }}>faded</span><span> plain</span></div>;
}
`;
interface Engine {
  prepare(): Promise<unknown>;
}
interface Renderer {
  SproutSurface: unknown;
}
/** The built packages the page imports (see the header); by path, so that type checking does not need them. */
const built = (name: string) => import(/* @vite-ignore */ resolve(import.meta.dirname, `../../packages/${name}/dist/index.js`));

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const unmounts: (() => void)[] = [];
let engine: unknown;
beforeAll(async () => {
  engine = await ((await built("session")) as Engine).prepare();
});
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  vi.stubGlobal("requestAnimationFrame", (callback: (at: number) => void) => setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  window.matchMedia = ((query: string) => ({ matches: false, media: query, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  for (const unmount of unmounts.splice(0)) unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
function mount(node: unknown): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  root.render(node);
  unmounts.push(() => root.unmount());
  return container;
}
const until = async (test: () => boolean, what: string, container: HTMLElement) => {
  const deadline = Date.now() + 10_000;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${container.innerHTML.slice(0, 2500)}`);
    await sleep(10);
  }
};

describe("a span's opacity through the page's real block, session and renderer", () => {
  it("ChatBlock draws <span style={{ opacity: 0.5 }}> with its opacity and reports no PROP_DROPPED; Details says which primitives it was drawn as", async () => {
    const message: ChatAgentMessage = { kind: "agent", id: "a_1", seq: 2, version: 2, at: 1000, turnId: "gen_1", cause: { kind: "generate", userMessageId: "u_1" }, status: "done", text: "", tools: [], delivery: "oneshot", provider: "scripted", surface: { scopeId: "channel-generative-ui", surfaceId: "ui-1", surfaceGeneration: 1, stateSchemaVersion: 1 }, source: SOURCE, sourceRevision: 1 };
    // No access link: the block has no server behind it, as on a page opened without one. Drawing does not need it.
    const props: ChatBlockProps = { engine: engine as never, message, input: { kind: "source", source: SOURCE, sourceRevision: 1 }, connection: new ServerConnection("", null), viewerId: "you-test", host: { resolveResource: () => null, openLink: () => undefined }, autoLive: true };
    const container = mount(React.createElement(ChatBlock, props));
    const details = () => container.querySelector<HTMLElement>('[data-testid="block-details"]');
    await until(() => details()?.dataset.status === "ready", "the finished interface", container);

    // Drawn: both spans, the first one with its opacity, in a frame that says which primitives it is.
    const spans = [...container.querySelectorAll<HTMLElement>("[data-sprout-content] span")].filter((span) => /faded|plain/.test(span.textContent ?? "") && span.children.length === 0);
    expect(spans.map((span) => [span.textContent, span.style.opacity])).toEqual([["faded", "0.5"], [" plain", ""]]);
    expect(container.querySelector("[data-sprout-primitives]")!.getAttribute("data-sprout-primitives")).toBe("portable-primitives/2");
    // Nothing was dropped: no code beside "Details", none listed inside it.
    expect(details()!.dataset.codes).toBe("");
    const listed = container.querySelector('[data-testid="block-diagnostics"]')!.textContent!;
    expect(listed).not.toContain("PROP_DROPPED");
    expect(listed).toContain("none");
    expect(container.querySelector('[data-testid="block-primitives"]')!.textContent).toBe("portable/1 · portable-primitives/2");
  });

  it("the same source on the same surface component under /1 (the library's default) drops the opacity and says PROP_DROPPED: the version is what makes the difference", async () => {
    const { SproutSurface } = (await built("renderer-react")) as Renderer;
    const draw = async (primitivesVersion: string | undefined) => {
      const codes: string[] = [];
      let status = "";
      const container = mount(React.createElement(SproutSurface, {
        engine, surfaceId: `ui-${primitivesVersion?.slice(-1) ?? "default"}`, catalog: RAFT_UI_CATALOG, components: RAFT_UI_RENDERERS, profile: "portable/1", source: SOURCE,
        ...(primitivesVersion === undefined ? {} : { primitivesVersion }),
        onDiagnostics: (found: readonly { code: string; message: string }[]) => void codes.push(...found.map((d) => `${d.code}: ${d.message}`)),
        onResult: (result: { status: string }) => void (status = result.status),
      }));
      await until(() => status === "ready", `the surface under ${primitivesVersion ?? "the default"}`, container);
      const faded = [...container.querySelectorAll<HTMLElement>("span")].find((span) => span.textContent === "faded" && span.children.length === 0)!;
      return { codes, opacity: faded.style.opacity };
    };
    const one = await draw("portable-primitives/1");
    expect(one.opacity).toBe("");
    expect(one.codes.filter((line) => line.startsWith("PROP_DROPPED"))).toEqual([expect.stringContaining("opacity")]);
    expect(await draw(undefined)).toEqual(one);
    expect(await draw(HOST_PRIMITIVES_VERSION)).toEqual({ codes: [], opacity: "0.5" });
  });
});
