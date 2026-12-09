import { describe, expect, it } from "vitest";
import {
  ALLOWED_HTML_TAGS,
  ALLOWED_INPUT_TYPES,
  collectVNodeIds,
  compareCatalogVersions,
  computeSourceHash,
  countCodePoints,
  extractSlotNames,
  findUnsafeSvgUseNodes,
  inlineImage,
  isSafeSvgPaintValue,
  prepareHtmlRenderProps,
  renderPlainTextFallback,
  sanitizeStyleObject,
  scopeCss,
  scopeStyleChildren,
  snapshotVNodeList,
  snapshotVNodeTree,
  utf8ByteLength,
  validateVNodeTree,
} from "../src/index.js";
import type { SharedSchema, VElement, VNodeCatalogPolicy } from "../src/index.js";

const TEST_CATALOG: VNodeCatalogPolicy = {
  Popover: { side: { enum: ["top", "bottom"] }, singleLine: "boolean" },
  Button: { label: "string" },
  Text: { weight: { enum: ["regular", "bold"] } },
};

describe("VNode allowlists, SVG ref graph, and Phase 1D security", () => {
  it("rejects 8 KB SVG paint ReDoS payload in < 5ms and validates VNode slots/IDs with mandatory catalog", () => {
    const adversarial = `var(--sprout-a,${" ".repeat(8_000)}!)`;
    const t0 = performance.now();
    expect(isSafeSvgPaintValue(adversarial)).toBe(false);
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(5);

    expect(countCodePoints("你好🚀")).toBe(3);
    expect(utf8ByteLength("你好🚀")).toBe(10);

    const tree: VElement = {
      id: "n0",
      tag: "Popover",
      props: { side: "bottom", singleLine: true },
      slots: {
        trigger: [{ id: "n1", tag: "Button", events: { click: "h_open" }, children: ["Details"] }],
        content: [{ id: "n2", tag: "Text", children: ["Hello"] }],
      },
    };
    expect(validateVNodeTree(tree, TEST_CATALOG).ok).toBe(true);
    expect(extractSlotNames(tree)).toEqual(["content", "trigger"]);
    expect(collectVNodeIds(tree)).toEqual(["n0", "n2", "n1"]);

    // Non-string SVG id / paint / clipPath props (e.g. `id={5}` or `id={true}`) must be rejected!
    expect(
      validateVNodeTree(
        { id: "s0", tag: "svg", children: [{ id: "g0", tag: "linearGradient", props: { id: 5 } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "s0", tag: "svg", children: [{ id: "g0", tag: "linearGradient", props: { id: true } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "s0", tag: "svg", children: [{ id: "p0", tag: "path", props: { fill: 123 } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);

    // SVG child tags (e.g. `<title>`, `<rect>`, `<path>`) MUST be rejected outside `<svg>`
    const strayTitle = validateVNodeTree(
      { id: "t0", tag: "title", children: ["Hijack"] },
      TEST_CATALOG,
    );
    expect(strayTitle.ok).toBe(false);
    expect(strayTitle.diagnostics.some((d) => d.code === "FORBIDDEN_VNODE_TAG")).toBe(true);
    expect(
      validateVNodeTree(
        { id: "s0", tag: "svg", children: [{ id: "t0", tag: "title", children: ["Safe"] }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(true);

    // `$parent`, `$ancestor`, and `$slots` structural policy constraints
    const constrainedCatalog: VNodeCatalogPolicy = {
      Tabs: {},
      TabsList: { $ancestor: ["Tabs"] },
      TabsTab: { $parent: ["TabsList"], value: "string" },
      Tooltip: { $slots: ["trigger"], content: "string" },
      Text: {},
    };
    expect(
      validateVNodeTree({ id: "o1", tag: "TabsList" }, constrainedCatalog).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "o2", tag: "Tabs", children: [{ id: "o3", tag: "TabsTab", props: { value: "a" } }] },
        constrainedCatalog,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        {
          id: "t1",
          tag: "Tabs",
          children: [
            { id: "tl", tag: "TabsList", children: [{ id: "tt", tag: "TabsTab", props: { value: "a" } }] },
          ],
        },
        constrainedCatalog,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        {
          id: "tip",
          tag: "Tooltip",
          props: { content: "Plain" },
          slots: { trigger: [{ id: "x", tag: "Text" }], content: [{ id: "y", tag: "Text" }] },
        },
        constrainedCatalog,
      ).ok,
    ).toBe(false);

    // `$children` restriction, root `<svg transform>` blocking, getter/TOCTOU rejection & version compare
    const selectPolicy: VNodeCatalogPolicy = {
      Select: { $children: ["SelectItem"], $slots: [] },
      SelectItem: { $parent: ["Select"], value: "string" },
      Banner: { title: "string" },
    };
    expect(
      validateVNodeTree(
        { id: "s1", tag: "Select", children: [{ id: "i1", tag: "SelectItem", props: { value: "a" } }] },
        selectPolicy,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        { id: "s2", tag: "Select", children: [{ id: "b1", tag: "Banner", props: { title: "Fake" } }] },
        selectPolicy,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "svg1", tag: "svg", props: { transform: "translate(0, -100)" } },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "svg2", tag: "svg", children: [{ id: "g1", tag: "g", props: { transform: "translate(4, 4)" } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(true);

    let getterReads = 0;
    const hostileKids: unknown[] = [];
    Object.defineProperty(hostileKids, 0, {
      enumerable: true,
      get() {
        getterReads++;
        return { id: "x", tag: "Text" };
      },
    });
    hostileKids.length = 1;
    expect(validateVNodeTree({ id: "r", tag: "Text", children: hostileKids }, constrainedCatalog).ok).toBe(false);
    expect(snapshotVNodeTree({ id: "r", tag: "Text", children: hostileKids })).toEqual({
      id: "r",
      tag: "Text",
      children: [],
    });
    expect(getterReads).toBe(0);

    const nonEnumNode: Record<string, unknown> = { id: "q", tag: "svg", children: [] };
    Object.defineProperty(nonEnumNode, "props", { enumerable: false, get: () => ({ id: "pwn" }) });
    expect(validateVNodeTree(nonEnumNode, TEST_CATALOG).ok).toBe(false);
    expect(snapshotVNodeTree(nonEnumNode)).toBeNull();

    expect(compareCatalogVersions("raft-ui@1", "raft-ui@1")).toBe("match");
    expect(compareCatalogVersions("raft-ui@1.2", "raft-ui@1.5")).toBe("match");
    expect(compareCatalogVersions("raft-ui@1.5", "raft-ui@1.2")).toBe("newer");
    expect(compareCatalogVersions("raft-ui@2", "raft-ui@1")).toBe("newer");
    expect(compareCatalogVersions("raft-ui@0", "raft-ui@1")).toBe("older");
    expect(compareCatalogVersions("raft-ui@01", "raft-ui@1")).toBe("incompatible");
    expect(compareCatalogVersions(" raft-ui@1 ", "raft-ui@1")).toBe("incompatible");
    expect(compareCatalogVersions("other@2", "raft-ui@1")).toBe("incompatible");
    expect(computeSourceHash("export default () => null")).toMatch(/^[0-9a-f]{16}$/);

    // Single-read Proxy protection & throwing `getPrototypeOf` in `snapshotVNodeTree`
    let proxyIdReads = 0;
    const doubleReadProxy = new Proxy(
      { id: "a", tag: "Text" } as Record<string, unknown>,
      {
        get(t, k) {
          if (k === "id") {
            proxyIdReads++;
            return proxyIdReads === 1 ? "a" : { toString() { throw new Error("boom"); } };
          }
          return t[k as string];
        },
      },
    );
    const clonedProxy = snapshotVNodeTree(doubleReadProxy) as Record<string, unknown> | null;
    expect(proxyIdReads).toBe(1);
    expect(clonedProxy?.id).toBe("a");

    const throwingProtoProxy = new Proxy({}, {
      getPrototypeOf() {
        throw new Error("boom-proto");
      },
    });
    expect(snapshotVNodeTree(throwingProtoProxy)).toBeNull();

    // Round-4 hardening: `$children: ["$text"]`, strict `compareCatalogVersions`, 256-key diagnostics,
    // revoked Proxy safety, bounded all-accessor children array, and malformed `renderPlainTextFallback`
    const textOnlyChildPolicy: VNodeCatalogPolicy = {
      Select: { $children: ["SelectItem"], $slots: [] },
      SelectItem: { $parent: ["Select"], $children: ["$text"], $slots: [], value: "string" },
      Text: {},
    };
    expect(
      validateVNodeTree(
        { id: "s1", tag: "Select", children: [{ id: "i1", tag: "SelectItem", props: { value: "a" }, children: ["Apple"] }] },
        textOnlyChildPolicy,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        {
          id: "s2",
          tag: "Select",
          children: [
            { id: "i2", tag: "SelectItem", props: { value: "a" }, children: [{ id: "t1", tag: "Text", children: ["Apple"] }] },
          ],
        },
        textOnlyChildPolicy,
      ).ok,
    ).toBe(false);

    expect(compareCatalogVersions("raft-ui@1.2", "RAFT-UI@1.2")).toBe("match");
    expect(compareCatalogVersions("x", "x")).toBe("incompatible");
    expect(compareCatalogVersions("garbage\u202e", "garbage\u202e")).toBe("incompatible");
    expect(compareCatalogVersions(["raft-ui@1.2"] as unknown as string, "raft-ui@1.2")).toBe("incompatible");
    expect(compareCatalogVersions(new String("raft-ui@1.2") as unknown as string, "raft-ui@1.2")).toBe("incompatible");
    expect(compareCatalogVersions({ toString: () => "raft-ui@1.2" } as unknown as string, "raft-ui@1.2")).toBe("incompatible");
    expect(compareCatalogVersions("raft-ui@1.2", 5 as unknown as string)).toBe("incompatible");

    const bigProps: Record<string, string> = {};
    for (let i = 0; i < 300; i++) bigProps[`k${i}`] = "v";
    const bigPropsCheck = validateVNodeTree({ id: "bp", tag: "Text", props: bigProps }, TEST_CATALOG);
    expect(bigPropsCheck.ok).toBe(false);
    expect(bigPropsCheck.diagnostics.some((d) => d.code === "INVALID_VNODE_PROPS")).toBe(true);
    let truncatedCount = 0;
    const snapBig = snapshotVNodeTree(
      { id: "bp", tag: "Text", props: bigProps },
      {
        onTruncated: () => {
          truncatedCount++;
        },
      },
    );
    expect(truncatedCount).toBe(1);
    expect(snapBig).toBeNull();

    const revoked = Proxy.revocable({ id: "r", tag: "Text" }, {});
    revoked.revoke();
    const revokedArr = Proxy.revocable([] as unknown[], {});
    revokedArr.revoke();
    expect(snapshotVNodeTree(revoked.proxy)).toBeNull();
    expect(validateVNodeTree(revoked.proxy, TEST_CATALOG).ok).toBe(false);
    expect(validateVNodeTree({ id: "a", tag: "Text", children: revokedArr.proxy }, TEST_CATALOG).ok).toBe(false);
    expect(
      validateVNodeTree({ id: "a", tag: "Text", slots: { s: revokedArr.proxy } }, TEST_CATALOG).ok,
    ).toBe(false);

    const hugeAccessorKids = new Proxy([] as unknown[], {
      get(t, k) {
        if (k === "length") return 3_000_000;
        return Reflect.get(t, k);
      },
      getOwnPropertyDescriptor(_t, k) {
        if (k === "length") return { value: 3_000_000, writable: true, enumerable: false, configurable: false };
        return { get: () => ({ id: "x", tag: "Text" }), enumerable: true, configurable: true };
      },
    });
    const tStart = performance.now();
    const clonedHuge = snapshotVNodeTree({ id: "a", tag: "Text", children: hugeAccessorKids }) as Record<string, unknown> | null;
    expect(performance.now() - tStart).toBeLessThan(1000);
    expect(clonedHuge?.children).toEqual([]);

    const malformedSnapshots = [
      {},
      { states: { vote: 5 } },
      { states: { phase: null }, lockedStates: null },
      { states: null, lockedStates: "bad" },
    ];
    const testSchema: SharedSchema = {
      vote: { kind: "perUser", value: "string<=40", read: "all", write: "channelMembers" },
      phase: { kind: "stage", stages: ["open", "closed"], advance: { "open->closed": "author" } },
    };
    for (const badSnap of malformedSnapshots) {
      const text = renderPlainTextFallback(testSchema, badSnap as never);
      expect(typeof text).toBe("string");
    }
  });

  it("enforces Phase 1D public HTML/CSS/SVG allowlist, CSS escape/breakout hardening, and inline image bounds", () => {
    const TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    // Public allowlist sanity
    expect(ALLOWED_HTML_TAGS.has("div")).toBe(true);
    expect(ALLOWED_HTML_TAGS.has("style")).toBe(true);
    expect(ALLOWED_HTML_TAGS.has("script")).toBe(false);
    expect(ALLOWED_HTML_TAGS.has("iframe")).toBe(false);
    expect(ALLOWED_HTML_TAGS.has("dialog")).toBe(false);
    expect(ALLOWED_HTML_TAGS.has("title")).toBe(false);
    expect(ALLOWED_INPUT_TYPES.has("text")).toBe(true);
    expect(ALLOWED_INPUT_TYPES.has("password")).toBe(false);
    expect(ALLOWED_INPUT_TYPES.has("file")).toBe(false);

    // Valid HTML + <style> + inline PNG + custom catalog style/className
    expect(
      validateVNodeTree(
        {
          id: "r1",
          tag: "div",
          props: { className: "card-wrap", id: "sec1", style: { display: "grid", gap: 8 } },
          children: [
            { id: "st1", tag: "style", children: [".card-wrap { color: var(--sprout-fg); } @keyframes pop { from { opacity: 0; } to { opacity: 1; } }"] },
            { id: "im1", tag: "img", props: { src: TINY_PNG, alt: "pixel", width: 1, height: 1 } },
            { id: "ln1", tag: "a", props: { href: "#sec1" }, children: ["Jump"] },
            { id: "bt1", tag: "Button", props: { label: "Go", className: "cta", style: { borderRadius: 999 } } },
          ],
        },
        TEST_CATALOG,
      ).ok,
    ).toBe(true);

    // Blocked HTML tags, password inputs, popover/autofocus, stray <title>, remote <img>
    for (const bad of [
      { id: "b1", tag: "dialog", props: { open: true }, children: ["Fake modal"] },
      { id: "b2", tag: "iframe", props: { src: "https://example.com" } },
      { id: "b3", tag: "title", children: ["Hijack"] },
      { id: "b4", tag: "input", props: { type: "password" } },
      { id: "b5", tag: "input", props: { type: "file" } },
      { id: "b6", tag: "div", props: { popover: "auto" } },
      { id: "b7", tag: "input", props: { type: "text", autofocus: true } },
      { id: "b8", tag: "img", props: { src: "https://evil.test/tracker.png", alt: "x" } },
      { id: "b9", tag: "div", props: { style: { viewTransitionName: "root" } } },
      { id: "b10", tag: "div", props: { style: { anchorName: "--a" } } },
      { id: "b11", tag: "div", props: { style: { backgroundImage: "url(https://evil.test/bg.png)" } } },
      { id: "b12", tag: "style", children: ["@import url('https://evil.test/a.css');"] },
      { id: "b13", tag: "div", props: { id: "a:hover" } },
    ]) {
      expect(validateVNodeTree(bad, TEST_CATALOG).ok, JSON.stringify(bad)).toBe(false);
    }

    // CSS scoper: scoping, :root/html/body rewrite, quote-brace breakout, escapes, forbidden props/pseudos, url smuggling
    const scoped = scopeCss(
      [
        ":root { --accent: #2563eb; }",
        "body { margin: 0; }",
        '.card { color: var(--accent); background: url(#grad); animation: pulse 1s ease; }',
        "#sec { view-transition-name: root; anchor-name: --x; position-anchor: --x; position-try-fallbacks: flip-block; padding: 8px; }",
        '@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }',
        '@import "https://evil.test/x.css";',
        '@font-face { font-family: Evil; src: url(https://evil.test/f.woff2); }',
        '@property --x { syntax: "*"; inherits: false; }',
        'a { content: "}"; } body { position: fixed; top: 0; }',
        'div::view-transition { display: none; }',
        'div::\\76iew-transition { display: none; }',
        'div::backdrop { background: black; }',
        '.esc { background: u\\72l(https://evil.test/leak.png); }',
        '.smug { background: url("#ok" https://evil.test/leak.png); }',
        '.nest { color: green; div { color: red; background: blue; } }',
        '@container sprout-card (max-width: 400px) { .card { gap: 4px; } }',
      ].join("\n"),
      "sp_r1_root",
      "sp_r1_",
      (c) => `sp_r1_c-${c}`,
    );
    expect(scoped.css).toContain(".sp_r1_root{--accent:#2563eb}");
    expect(scoped.css).toContain(".sp_r1_root .sp_r1_c-card");
    expect(scoped.css).toContain("url(#sp_r1_grad)");
    expect(scoped.css).toContain("animation:sp_r1_pulse 1s ease");
    expect(scoped.css).toContain("@keyframes sp_r1_pulse");
    expect(scoped.css).toContain(".sp_r1_root #sp_r1_sec{padding:8px}");
    expect(scoped.css).toContain("@container sprout-card (max-width: 400px){.sp_r1_root .sp_r1_c-card{gap:4px}}");
    expect(scoped.css).toContain(".sp_r1_root .sp_r1_c-nest{color:green}");
    expect(scoped.css).not.toContain("background:blue");
    expect(scoped.css).not.toContain("@import");
    expect(scoped.css).not.toContain("@font-face");
    expect(scoped.css).not.toContain("@property");
    expect(scoped.css).not.toContain("view-transition");
    expect(scoped.css).not.toContain("anchor-name");
    expect(scoped.css).not.toContain("position-anchor");
    expect(scoped.css).not.toContain("position-try");
    expect(scoped.css).not.toContain("backdrop");
    expect(scoped.css).not.toContain("evil.test");
    expect(scoped.css).toContain('.sp_r1_root a{content:"}"}');
    // `:root` layout-escape declarations (`position: fixed; top: 0`) are stripped (P0-2 hardening).
    expect(scoped.css).not.toContain("position:fixed");
    expect(scoped.droppedCount).toBeGreaterThan(0);

    // Round-2 security regressions (Tenny PR #38 must-fix #1-#5 + should-fix):
    // #1: string-comment masking (`"/*"`, `"\2f*"`, `"/\*"`) CANNOT hide following `url(...)` or `image-set(...)`
    expect(scopeCss('li::before{content:"\\2f*" url(http://127.0.0.1:9/x.png)}', "r", "p_").css).toBe("");
    expect(scopeCss('li{list-style:"/\\*" url(http://127.0.0.1:9/y.png)}', "r", "p_").css).toBe("");
    expect(scopeCss('a{background:"\\2f*" image-set("http://e/x" 1x)}', "r", "p_").css).toBe("");
    expect(scopeCss('a{content:"\\2f*"} @import "http://e/x.css";', "r", "p_").css).not.toContain("@import");
    expect(sanitizeStyleObject({ listStyle: '"/*" url(http://127.0.0.1:9/z.png)' })!.style).toEqual({});
    // #2: mixed-case forbidden properties in `<style>` & inline `style` + text-security + app-region + timeline-scope + anchor()
    expect(
      scopeCss(
        "a{View-Transition-Name:pwn;VIEW-TRANSITION-NAME:pwn;-webkit-text-security:disc;app-region:drag;-webkit-app-region:drag;timeline-scope:--x;anchor-scope:all;inset-area:top;top:anchor(--h bottom);color:red}",
        "r",
        "p_",
      ).css,
    ).toBe(".r a{color:red}");
    expect(
      sanitizeStyleObject({
        "View-Transition-Name": "pwn",
        WebkitTextSecurity: "disc",
        cssText: "position:fixed",
        color: "red; view-transition-name: x",
        animation: "x 1s !important",
        borderRadius: 8,
      })!.style,
    ).toEqual({ borderRadius: 8 });
    // Vendor-prefixed safe properties work in `<style>` AND pass `validateVNodeTree`
    const vendorCss = ".clamp{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;-webkit-background-clip:text;overflow:hidden}";
    expect(scopeCss(vendorCss, "", "").droppedCount).toBe(0);
    expect(validateVNodeTree({ id: "vs", tag: "style", children: [vendorCss] }, TEST_CATALOG).ok).toBe(true);
    // #3: `name` dropped on `<form>`/`<img>`, scoped on controls & `<details>`; autoComplete="off" enforced; orphan submit downgraded
    expect(prepareHtmlRenderProps("form", { name: "getElementById" }, { scopePrefix: "sp_r1_" }).props).toEqual({ autoComplete: "off" });
    expect(prepareHtmlRenderProps("img", { name: "createElement", src: TINY_PNG }, { scopePrefix: "sp_r1_" }).props.name).toBeUndefined();
    expect(prepareHtmlRenderProps("input", { type: "radio", name: "plan" }, { scopePrefix: "sp_r1_" }).props).toEqual({
      type: "radio",
      name: "sp_r1_plan",
      autoComplete: "off",
    });
    expect(prepareHtmlRenderProps("details", { name: "grp" }, { scopePrefix: "sp_r1_" }).props).toEqual({ name: "sp_r1_grp" });
    expect(prepareHtmlRenderProps("button", { type: "submit" }, { scopePrefix: "sp_r1_", inForm: false }).props.type).toBe("button");
    expect(prepareHtmlRenderProps("button", { type: "submit" }, { scopePrefix: "sp_r1_", inForm: true }).props.type).toBe("submit");
    expect(prepareHtmlRenderProps("div", { "aria-details": "d1", "aria-errormessage": "e1", "aria-flowto": "f1" }, { scopePrefix: "sp_r1_" }).props).toEqual({
      "aria-details": "sp_r1_d1",
      "aria-errormessage": "sp_r1_e1",
      "aria-flowto": "sp_r1_f1",
    });
    // #4: SVG `<use>` billion-laughs exponential nesting & wide fanout rejected
    const useBomb = {
      id: "svg_b",
      tag: "svg",
      children: [
        {
          id: "d",
          tag: "defs",
          children: [
            { id: "l0", tag: "g", props: { id: "l0" }, children: [{ id: "r0", tag: "rect" }] },
            { id: "l1", tag: "g", props: { id: "l1" }, children: [{ id: "u0", tag: "use", props: { href: "#l0" } }] },
          ],
        },
        { id: "u1", tag: "use", props: { href: "#l1" } },
      ],
    };
    expect(findUnsafeSvgUseNodes(useBomb).count).toBeGreaterThan(0);
    expect(validateVNodeTree(useBomb, TEST_CATALOG).ok).toBe(false);
    // #5: `<select>` `appearance: base-select` + `::picker(select)` blocked via pseudo-element allowlist & forbidden value
    expect(scopeCss("select,::picker(select){appearance:base-select} ::picker(select){width:800px;height:600px}", "r", "p_").css).toBe("");
    expect(scopeCss(".x{--a:base-select;appearance:var(--a)}", "r", "p_").css).not.toContain("base-select");
    expect(scopeCss(":root ~ *{display:none} html + div{color:red}", "r", "p_").css).toBe("");
    // Should-fix #3 & #4: 14,970-char stylesheet stays idempotent <= 20 KB; `@layer sprout-host,sprout-guest;` always emitted
    const longBenign = ".a{color:red}".repeat(1150) + ".z{color:rgb(1,2,3)}";
    const normLong = scopeCss(longBenign, "", "");
    expect(normLong.css.length).toBeLessThanOrEqual(20_000);
    expect(normLong.css).toContain(".z{color:rgb(1,2,3)}");
    expect(scopeCss(normLong.css, "", "").droppedCount).toBe(0);
    expect(scopeCss(normLong.css, "", "").css).toBe(normLong.css);
    expect(scopeStyleChildren([".a{color:red}"], "sp_r1_")).toMatch(/^@layer sprout-host,sprout-guest;\n@layer sprout-guest\{/);

    // Inline style sanitization & keyframe renaming
    const cleanStyle = sanitizeStyleObject(
      {
        color: "red",
        animationName: "pulse",
        clipPath: "url(#c1)",
        viewTransitionName: "bad",
        positionAnchor: "--bad",
        backgroundImage: "image-set(url(https://evil.test/a.png) 1x)",
      },
      { scopePrefix: "sp_r2_", keyframes: ["pulse"] },
    )!;
    expect(cleanStyle.style).toEqual({
      color: "red",
      animationName: "sp_r2_pulse",
      clipPath: "url(#sp_r2_c1)",
    });
    expect(cleanStyle.dropped).toEqual(["viewTransitionName", "positionAnchor", "backgroundImage"]);

    // Inline image validator: valid 1x1 PNG vs SVG, GIF, APNG (`acTL`), malformed, >8KB
    expect(inlineImage(TINY_PNG)).toBe(TINY_PNG);
    expect(inlineImage("data:image/svg+xml;base64,PHN2Zy8+")).toBeUndefined();
    expect(inlineImage("data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")).toBeUndefined();
    const apngBytes = Buffer.concat([
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      Buffer.from("acTL"),
    ]);
    expect(inlineImage(`data:image/png;base64,${apngBytes.toString("base64")}`)).toBeUndefined();
    expect(inlineImage(`data:image/png;base64,${"A".repeat(8_100)}`)).toBeUndefined();

    // prepareHtmlRenderProps blocks password input, scopes IDs/classes/hrefs, and marks text inputs
    expect(prepareHtmlRenderProps("input", { type: "password" }, { scopePrefix: "sp_r1_" }).dropElement).toBe(true);
    const prepText = prepareHtmlRenderProps(
      "input",
      { id: "email", className: "fld", type: "email" },
      { scopePrefix: "sp_r1_" },
    );
    expect(prepText.dropElement).toBe(false);
    expect(prepText.isTextInput).toBe(true);
    expect(prepText.props).toEqual({
      id: "sp_r1_email",
      className: "sp_r1_c-fld",
      type: "email",
      autoComplete: "off",
    });

    // Deeply nested `@media` DoS (> 8 levels) & unterminated comment safely bounded/stripped
    const deepNested = `${"@media all { ".repeat(30)}.a { color: red; }${" }".repeat(30)} /* unterminated`;
    const deepScoped = scopeCss(deepNested, "sp_r1_root", "sp_r1_");
    expect(deepScoped.css).toBe("");
    expect(deepScoped.droppedCount).toBeGreaterThan(0);

    // snapshotVNodeList shares ONE maxNodes budget across many top-level roots
    const manyRoots = Array.from({ length: 50 }, (_, i) => ({
      id: `r${i}`,
      tag: "div",
      children: Array.from({ length: 20 }, (__, j) => ({ id: `c${i}_${j}`, tag: "span", children: ["x"] })),
    }));
    const snapList = snapshotVNodeList(manyRoots, { maxNodes: 30 });
    expect(snapList.nodes.length).toBeLessThanOrEqual(2);
  });

});
