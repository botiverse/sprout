import { describe, expect, it } from "vitest";
import {
  MAX_SVG_PATH_D_CHARS,
  analyzeSvgRefGraph,
  isForbiddenCssProperty,
  sanitizeStyleObject,
  scopeCss,
  scopeElementId,
  snapshotVNodeList,
  validateVNodeTree,
} from "../src/index.js";
import type { VNodeCatalogPolicy } from "../src/index.js";

const TEST_CATALOG: VNodeCatalogPolicy = {
  Popover: { side: { enum: ["top", "bottom"] }, singleLine: "boolean" },
  Button: { label: "string" },
  Text: { weight: { enum: ["regular", "bold"] } },
};

describe("CSS Syntax L3 and Round 2-5 security hardening", () => {
  it("enforces Round-2 CSS Syntax L3 hardening, unified SVG ref graph (depth-1 containers, duplicate/forged IDs), and nested <form> ban", () => {
    // Must-fix #1: vendor-prefixed `-webkit-image-set` / `-webkit-user-modify` / `webkitAppRegion` blocked in <style> and inline
    expect(scopeCss('.a{background-image:-webkit-image-set("http://x/hit" 1x)}', "r", "p_").css).toBe("");
    expect(scopeCss('.a{-webkit-user-modify:read-write}', "r", "p_").css).toBe("");
    expect(
      sanitizeStyleObject({
        backgroundImage: '-webkit-image-set("http://x/hit" 1x)',
        webkitAppRegion: "drag",
        WebkitUserModify: "read-write",
        color: "blue",
      })!.style,
    ).toEqual({ color: "blue" });

    // Must-fix #2: unquoted `url(` containing `/*` or `*/` rejected per CSS Syntax L3 §4.3.6 (no comments in unquoted url)
    expect(sanitizeStyleObject({ backgroundImage: "url(#a/*), url(http://x/hit), url(*/)" })!.style).toEqual({});
    expect(sanitizeStyleObject({ backgroundImage: "url(/*/../api/logout?x=*/#a)" })!.style).toEqual({});
    expect(scopeCss(".a{background-image:url(#a/*), url(http://x/hit), url(*/)}", "r", "p_").css).toBe("");

    // Must-fix #3: `/<style*"*<style/` cannot synthesize `/*"*/` comment or smuggle unscoped rules / `</style>`
    const smuggled = `.a/<style*"*<style/, #hostbar, #between/<style*"*<style/{display:none}`;
    expect(scopeCss(smuggled, "r", "p_").css).toBe("");
    expect(scopeCss('.a{content:"</style><img src=x>"}', "r", "p_").css).not.toContain("</style");
    expect(scopeCss('~ *{color:red} + *{color:blue}', "r", "p_").css).toBe("");
    // CSS Values 5 `attr(x type(<image>))` and `attr(x type(*))` blocked
    expect(scopeCss('.a{background-image:attr(data-u type(<image>))}', "r", "p_").css).toBe("");
    expect(scopeCss('.a{background-image:attr(data-u type(*))}', "r", "p_").css).toBe("");

    // Should-fix #1, #2, #3, #8: `content:"{"` preserved, O(n) perf on `<st` / `attr((`, 3333 rules 0 drops, attr selector scoping
    const legitBrace = scopeCss('.q{color:rgb(0,128,0)}.q::before{content:"{"}', "sp_root", "sp_");
    expect(legitBrace.droppedCount).toBe(0);
    expect(legitBrace.css).toContain('content:"{"');

    const t0 = performance.now();
    scopeCss("<st".repeat(3333) + "yle".repeat(3333), "r", "p_");
    scopeCss("attr(".repeat(2000) + ")".repeat(2000), "r", "p_");
    expect(performance.now() - t0).toBeLessThan(150);

    const exact20k = "a{b:c}".repeat(3333);
    const res20k = scopeCss(exact20k, "", "");
    expect(res20k.droppedCount).toBe(0);
    expect(res20k.css.length).toBe(exact20k.length);

    const attrScoped = scopeCss(
      'input[name="plan"]:checked+span{color:red} label[for=q]{color:blue} [id=q]{color:green} a[href="#q"]{color:teal}',
      "sp_root",
      "sp_",
    );
    expect(attrScoped.css).toContain('input[name="sp_plan"]:checked+span');
    expect(attrScoped.css).toContain("label[for=sp_q]");
    expect(attrScoped.css).toContain("[id=sp_q]");
    expect(attrScoped.css).toContain('a[href="#sp_q"]');

    // Must-fix #6 & #7: decoy duplicate IDs across catalog/HTML/SVG, forged `h_<16-hex>` IDs, unresolved refs, and depth>1 containers
    const decoyBomb = {
      id: "root",
      tag: "div",
      children: [
        { id: "dec", tag: "Card", props: { title: "x" }, children: [{ id: "ds", tag: "svg", children: [{ id: "dg", tag: "g", props: { id: "a1" } }] }] },
        {
          id: "real",
          tag: "svg",
          children: [
            { id: "df", tag: "defs", children: [{ id: "c0", tag: "circle", props: { id: "a0" } }, { id: "g1", tag: "g", props: { id: "a1" }, children: [{ id: "u0", tag: "use", props: { href: "#a0" } }] }] },
            { id: "u1", tag: "use", props: { href: "#a1" } },
          ],
        },
      ],
    };
    expect(validateVNodeTree(decoyBomb, TEST_CATALOG).ok).toBe(false);

    // Unresolved `<use>` rejected everywhere; zero-hash injective `scopeElementId` rejects overlong IDs cleanly
    expect(validateVNodeTree({ id: "s", tag: "svg", children: [{ id: "u", tag: "use", props: { href: "#h_0123456789abcdef" } }] }, TEST_CATALOG).ok).toBe(false);
    const fnvA = `${"a".repeat(52)}XF_QJqIVclK`;
    const fnvB = `${"a".repeat(52)}pFkD2alFtyM`;
    expect(scopeElementId("sp_", fnvA)).toBe(`sp_${fnvA}`);
    expect(scopeElementId("sp_", fnvB)).toBe(`sp_${fnvB}`);
    expect(scopeElementId("sp_", fnvA)).not.toBe(scopeElementId("sp_", fnvB));
    expect(scopeElementId("spv2_1_", fnvA, 64)).toBeNull();

    // Unresolved `<use>` and depth>1 marker/mask/pattern/clipPath/usemarker all rejected
    const markerChain = {
      id: "s",
      tag: "svg",
      children: [
        {
          id: "df",
          tag: "defs",
          children: [
            { id: "m1", tag: "marker", props: { id: "m1" }, children: [{ id: "p1", tag: "path", props: { d: "M0 0", markerMid: "url(#m2)" } }] },
            { id: "m2", tag: "marker", props: { id: "m2" }, children: [{ id: "p2", tag: "path", props: { d: "M0 0" } }] },
          ],
        },
        { id: "pr", tag: "path", props: { d: "M0 0", markerMid: "url(#m1)" } },
      ],
    };
    expect(validateVNodeTree(markerChain, TEST_CATALOG).ok).toBe(false);

    const maskChain = {
      id: "s",
      tag: "svg",
      children: [
        {
          id: "df",
          tag: "defs",
          children: [
            { id: "k1", tag: "mask", props: { id: "k1" }, children: [{ id: "r1", tag: "rect", props: { mask: "url(#k2)" } }] },
            { id: "k2", tag: "mask", props: { id: "k2" }, children: [{ id: "r2", tag: "rect" }] },
          ],
        },
        { id: "rr", tag: "rect", props: { mask: "url(#k1)" } },
      ],
    };
    expect(validateVNodeTree(maskChain, TEST_CATALOG).ok).toBe(false);

    const useMarker = {
      id: "s",
      tag: "svg",
      children: [
        {
          id: "df",
          tag: "defs",
          children: [
            { id: "m1", tag: "marker", props: { id: "m1" }, children: [{ id: "p1", tag: "path", props: { d: "M0 0" } }] },
            { id: "t1", tag: "path", props: { id: "t", d: "M0 0", markerMid: "url(#m1)" } },
          ],
        },
        { id: "u1", tag: "use", props: { href: "#t" } },
      ],
    };
    expect(validateVNodeTree(useMarker, TEST_CATALOG).ok).toBe(false);

    // Valid depth-1 gradient + clipPath + icon `<use>` with gradient inside PASSES cleanly
    const validSvg = {
      id: "w",
      tag: "div",
      children: [
        { id: "st", tag: "style", children: [".bar{fill:url(#grad)}"] },
        {
          id: "s",
          tag: "svg",
          children: [
            {
              id: "df",
              tag: "defs",
              children: [
                { id: "lg", tag: "linearGradient", props: { id: "grad" }, children: [{ id: "s0", tag: "stop", props: { offset: "0", stopColor: "red" } }] },
                { id: "cp", tag: "clipPath", props: { id: "cp" }, children: [{ id: "rc", tag: "rect", props: { width: 10, height: 10 } }] },
                { id: "ic", tag: "g", props: { id: "icon" }, children: [{ id: "cc", tag: "circle", props: { r: 4, fill: "url(#grad)" } }] },
              ],
            },
            { id: "r0", tag: "rect", props: { className: "bar", clipPath: "url(#cp)" } },
            { id: "u0", tag: "use", props: { href: "#icon" } },
          ],
        },
      ],
    };
    expect(validateVNodeTree(validSvg, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });

    // Must-fix #8: nested `<form>` inside `<form>` rejected
    const nestedForm = {
      id: "f1",
      tag: "form",
      children: [{ id: "p1", tag: "p", children: [{ id: "f2", tag: "form", children: [{ id: "i1", tag: "input", props: { type: "text" } }] }] }],
    };
    expect(validateVNodeTree(nestedForm, TEST_CATALOG).ok).toBe(false);
  });

  it("enforces Round-3 CSS/SVG security & ergonomics fixes (inline trim, mixed-case SSR keys, pattern/mask/marker removal, injective IDs, SVG ref budgets, CSS round-trips)", () => {
    // R3 Must-Fix #1: Unicode whitespace/format chars stripped by JS `.trim()` rejected in inline `style`, `<style>`, & validator
    for (const badVal of [
      '\u00A0url("http://evil.test/x")',
      '\uFEFFurl("http://evil.test/x")',
      '\u3000url("http://evil.test/x")',
      '\u2028url("http://evil.test/x")',
      '\u2029url("http://evil.test/x")',
      "\u3000base-select",
    ]) {
      const res = sanitizeStyleObject({ backgroundImage: badVal, appearance: badVal });
      expect(res?.style.backgroundImage).toBeUndefined();
      expect(res?.style.appearance).toBeUndefined();
      expect(
        validateVNodeTree({ id: "d", tag: "div", props: { style: { backgroundImage: badVal } } }, TEST_CATALOG).ok,
      ).toBe(false);
    }
    const nbspCss = scopeCss(`.a{background-image:\u00A0url("http://evil.test/x");color:red}`, "sp_r", "sp_");
    expect(nbspCss.css).not.toContain("evil.test");
    expect(nbspCss.css).toContain("color:red");

    // R3 Must-Fix #2: mixed hyphen + uppercase inline style keys rejected
    for (const badKey of ["view-transitionName", "-webkit-textSecurity", "background-Image", "clip-Path"]) {
      expect(isForbiddenCssProperty(badKey)).toBe(true);
      const res = sanitizeStyleObject({ [badKey]: "none", color: "red" });
      expect(res?.style[badKey]).toBeUndefined();
      expect(res?.style.color).toBe("red");
      expect(
        validateVNodeTree({ id: "d", tag: "div", props: { style: { [badKey]: "none" } } }, TEST_CATALOG).ok,
      ).toBe(false);
    }

    // R3 Should-Fix #4: whitespace-only custom properties (`--tw-ring-inset: ;`) pass
    const emptyVarCss = scopeCss(".a{--tw-ring-inset: ;color:red}", "sp_r", "sp_");
    expect(emptyVarCss.css).toContain("--tw-ring-inset:");
    expect(emptyVarCss.droppedCount).toBe(0);
    const emptyVarInline = sanitizeStyleObject({ "--tw-ring-inset": " ", color: "red" });
    expect(emptyVarInline?.style["--tw-ring-inset"]).toBe(" ");
    expect(
      validateVNodeTree({ id: "d", tag: "div", props: { style: { "--tw-ring-inset": " " } } }, TEST_CATALOG),
    ).toEqual({ ok: true, diagnostics: [] });

    // R3 Should-Fix #5: CSS serialization round-trip shapes (`1\65 3`, `\-`, interleaved `a:nth-child([(]))`)
    const dimCss = scopeCss(".a{--x:1\\65 3;width:10px}", "sp_r", "sp_");
    expect(dimCss.css).not.toContain("1e3");
    expect(dimCss.css).toContain("1\\65 3");
    const loneHyphen = scopeCss(".a{--x:\\-;color:red}", "sp_r", "sp_");
    expect(loneHyphen.css).toContain("\\-");
    const interleaved = scopeCss("a:nth-child([(])){color:red}.ok{color:blue}", "sp_r", "sp_");
    expect(interleaved.css).not.toContain("nth-child");
    expect(interleaved.css).toContain("color:blue");

    // R3 Must-Fix #3: `pattern`, `mask`, `marker` tags & props completely removed (blocks inherited `<g fill="url(#p2)">` bombs)
    for (const bannedTag of ["pattern", "mask", "marker"] as const) {
      expect(
        validateVNodeTree(
          { id: "s", tag: "svg", children: [{ id: "b", tag: bannedTag, props: { id: "x" } }] },
          TEST_CATALOG,
        ).ok,
      ).toBe(false);
    }
    expect(
      validateVNodeTree(
        { id: "s", tag: "svg", children: [{ id: "r", tag: "rect", props: { mask: "url(#m)" } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);

    // R3 Should-Fix #6: `analyzeSvgRefGraph` keeps FIRST duplicate `id` and marks later duplicates in `duplicateIdNodes`
    const firstGrad = { id: "lg1", tag: "linearGradient", props: { id: "paint0" }, children: [{ id: "st1", tag: "stop", props: { offset: "0", stopColor: "red" } }] };
    const secondGrad = { id: "lg2", tag: "linearGradient", props: { id: "paint0" }, children: [{ id: "st2", tag: "stop", props: { offset: "0", stopColor: "blue" } }] };
    const dupGraph = analyzeSvgRefGraph({
      id: "w",
      tag: "div",
      children: [
        { id: "s1", tag: "svg", children: [{ id: "d1", tag: "defs", children: [firstGrad] }, { id: "r1", tag: "rect", props: { fill: "url(#paint0)" } }] },
        { id: "s2", tag: "svg", children: [{ id: "d2", tag: "defs", children: [secondGrad] }, { id: "r2", tag: "rect", props: { fill: "url(#paint0)" } }] },
      ],
    });
    expect(dupGraph.hasDuplicateId).toBe(true);
    expect(dupGraph.duplicateIdNodes.has(firstGrad)).toBe(false);
    expect(dupGraph.duplicateIdNodes.has(secondGrad)).toBe(true);

    // R3 Should-Fix #7 + R4 Should-Fix #1: `<path d>` cap (`MAX_SVG_PATH_D_CHARS = 16384`) allows 5.5 KB charts / 6 KB logos, rejects >16 KB + card-wide >64 KB
    expect(
      validateVNodeTree(
        { id: "s", tag: "svg", children: [{ id: "p", tag: "path", props: { d: `M0 0 ${"L1 1 ".repeat(1200)}` } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        { id: "s", tag: "svg", children: [{ id: "p", tag: "path", props: { d: `M0 0 ${"L1 1 ".repeat(3500)}` } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);
    expect(MAX_SVG_PATH_D_CHARS).toBe(16_384);

    const heavyPath = `M0 0 ${"L1 1 ".repeat(640)}`; // ~3205 chars -> geometry cost ~102
    const fanoutUse = {
      id: "s",
      tag: "svg",
      children: [
        { id: "df", tag: "defs", children: [{ id: "p0", tag: "path", props: { id: "hp", d: heavyPath } }] },
        ...Array.from({ length: 60 }, (_, i) => ({ id: `u_${i}`, tag: "use", props: { href: "#hp" } })),
      ],
    };
    expect(validateVNodeTree(fanoutUse, TEST_CATALOG).ok).toBe(false);

    const heavyClip = {
      id: "s",
      tag: "svg",
      children: [
        {
          id: "df",
          tag: "defs",
          children: [
            {
              id: "cp",
              tag: "clipPath",
              props: { id: "bigcp" },
              children: Array.from({ length: 200 }, (_, i) => ({ id: `rc_${i}`, tag: "rect", props: { width: 1, height: 1 } })),
            },
          ],
        },
        ...Array.from({ length: 30 }, (_, i) => ({ id: `g_${i}`, tag: "rect", props: { clipPath: "url(#bigcp)" } })),
      ],
    };
    expect(validateVNodeTree(heavyClip, TEST_CATALOG).ok).toBe(false);

    // `<use>` carrying its own `clipPath="url(#bigcp)"` is also checked & bounded!
    const useWithHeavyClip = {
      id: "s",
      tag: "svg",
      children: [
        {
          id: "df",
          tag: "defs",
          children: [
            { id: "t0", tag: "rect", props: { id: "tiny", width: 2, height: 2 } },
            {
              id: "cp",
              tag: "clipPath",
              props: { id: "bigcp" },
              children: Array.from({ length: 200 }, (_, i) => ({ id: `rc_${i}`, tag: "rect", props: { width: 1, height: 1 } })),
            },
          ],
        },
        ...Array.from({ length: 30 }, (_, i) => ({
          id: `u_${i}`,
          tag: "use",
          props: { href: "#tiny", clipPath: "url(#bigcp)" },
        })),
      ],
    };
    expect(validateVNodeTree(useWithHeavyClip, TEST_CATALOG).ok).toBe(false);

    // R3 Should-Fix #8: `<use>` referencing a `<g>` that uses or embeds a leaf `<clipPath>` PASSES cleanly
    const useWithLeafClip = {
      id: "s",
      tag: "svg",
      children: [
        {
          id: "df",
          tag: "defs",
          children: [
            { id: "cp", tag: "clipPath", props: { id: "c1" }, children: [{ id: "rc", tag: "rect", props: { width: 10, height: 10 } }] },
            { id: "ic", tag: "g", props: { id: "icon" }, children: [{ id: "cc", tag: "circle", props: { r: 4, clipPath: "url(#c1)" } }] },
          ],
        },
        { id: "u0", tag: "use", props: { href: "#icon" } },
      ],
    };
    expect(validateVNodeTree(useWithLeafClip, TEST_CATALOG)).toEqual({ ok: true, diagnostics: [] });

    // R3 Recorded: cross-root SVG sprite (`[svgDefs, svgUse]`) validates cleanly via `snapshotVNodeList`
    const spriteRoots = [
      { id: "s1", tag: "svg", children: [{ id: "df", tag: "defs", children: [{ id: "ic", tag: "g", props: { id: "spIcon" }, children: [{ id: "c", tag: "circle", props: { r: 4 } }] }] }] },
      { id: "s2", tag: "svg", children: [{ id: "u", tag: "use", props: { href: "#spIcon" } }] },
    ];
    const snapSprite = snapshotVNodeList(spriteRoots, {}, TEST_CATALOG);
    expect(snapSprite.prevalidated).toEqual([true, true]);
    expect(snapSprite.svgRefs.hasUnsafeSvgRef).toBe(false);
  });

  it("enforces Round-4 & Round-5 CSS/SVG hardening (canonical inline style keys, CSS d/shape/var blocks, attr allowlist, BOMs, strokeDasharray/offset removal, <text> in <clipPath>/<use>)", () => {
    // Must-Fix #1 + R5 capitalized DOM keys: missing-dash vendor prefixes (`webkit-text-security`, `webkit-user-modify`,
    // `webkit-app-region`, `webkit-animation`) canonicalize to unique kebab for check AND emit canonical React camelCase keys;
    // non-CSS DOM keys (`length`/`Length`, `parentRule`/`ParentRule`, `setProperty`/`SetProperty`) are dropped.
    const r4Style = sanitizeStyleObject(
      {
        "webkit-text-security": "disc",
        "webkit-user-modify": "read-write",
        "webkit-app-region": "drag",
        "webkit-animation": "spin 1s linear",
        "background-color": "red",
        "-webkit-line-clamp": 2,
        cssFloat: "left",
        length: 9,
        Length: 9,
        parentRule: "x",
        ParentRule: "x",
        SetProperty: "5",
        cssText: "color:red",
        d: 'path("M0 0L1 1")',
        clipPath: "var(--p)",
        offsetPath: "path(var(--s))",
        shapeOutside: "polygon(var(--c))",
        strokeDasharray: "4 2",
        strokeDashoffset: "2",
        appearance: "attr(title type(<custom-ident>))",
        color: "blue",
      },
      { scopePrefix: "sp_", keyframes: ["spin"] },
    );
    expect(r4Style).not.toBeNull();
    expect(r4Style!.style).toEqual({
      WebkitAnimation: "sp_spin 1s linear",
      backgroundColor: "red",
      WebkitLineClamp: 2,
      float: "left",
      color: "blue",
    });
    expect(r4Style!.dropped).toEqual(
      expect.arrayContaining([
        "webkit-text-security",
        "webkit-user-modify",
        "webkit-app-region",
        "length",
        "Length",
        "parentRule",
        "ParentRule",
        "SetProperty",
        "cssText",
        "d",
        "clipPath",
        "offsetPath",
        "shapeOutside",
        "strokeDasharray",
        "strokeDashoffset",
        "appearance",
      ]),
    );

    // Leading BOMs (single or repeated) in `<style>` stripped cleanly; CSS `d`, `ident()`, `attr(type(<custom-ident>))`,
    // oversized `clip-path: path()`, `var()`/`attr()`/`env()` inside shape functions or on `clip-path`/`offset-path`/`shape-outside`,
    // and `stroke-dasharray` / `stroke-dashoffset` all rejected in `<style>`
    const bomCss = scopeCss("\uFEFF\uFEFF.ok{color:green}", "sp_root", "sp_");
    expect(bomCss.droppedCount).toBe(0);
    expect(bomCss.css).toContain(".sp_c-ok{color:green}");

    const r4Sheet = scopeCss(
      [
        '.badD{d:path("M0 0L10 10")}',
        '.badClip{clip-path:path("' + "M0 0 L1 1 ".repeat(40) + '")}',
        ".badPathVar{clip-path:path(var(--s))}",
        ".badPolyVar{clip-path:polygon(var(--c))}",
        ".badShapeAttr{clip-path:shape(from attr(data-x) 0)}",
        ".badClipVar{clip-path:var(--cp)}",
        ".badOffsetVar{offset-path:var(--op)}",
        ".badShapeOutVar{shape-outside:var(--so)}",
        ".badCustomPathVar{--p:path(var(--s))}",
        ".badDash{stroke-dasharray:4 2}",
        ".badDashOff{stroke-dashoffset:2}",
        '.badAttr{appearance:attr(title type(<custom-ident>))}',
        '.badIdent{appearance:ident("base-" "select")}',
        ".okBorder{border:1px dashed #999}",
        '.okAttr{content:attr(data-x string, "hi")}',
        '.okClip{clip-path:polygon(0 0,100% 0,50% 100%)}',
      ].join(""),
      "sp_root",
      "sp_",
    );
    expect(r4Sheet.css).not.toContain("badD");
    expect(r4Sheet.css).not.toContain("badClip");
    expect(r4Sheet.css).not.toContain("badPathVar");
    expect(r4Sheet.css).not.toContain("badPolyVar");
    expect(r4Sheet.css).not.toContain("badShapeAttr");
    expect(r4Sheet.css).not.toContain("badClipVar");
    expect(r4Sheet.css).not.toContain("badOffsetVar");
    expect(r4Sheet.css).not.toContain("badShapeOutVar");
    expect(r4Sheet.css).not.toContain("badCustomPathVar");
    expect(r4Sheet.css).not.toContain("badDash");
    expect(r4Sheet.css).not.toContain("badAttr");
    expect(r4Sheet.css).not.toContain("badIdent");
    expect(r4Sheet.css).toContain("border:1px dashed #999");
    expect(r4Sheet.css).toContain('content:attr(data-x string,"hi")');
    expect(r4Sheet.css).toContain("clip-path:polygon(0 0,100% 0,50% 100%)");

    // Must-Fix #4: `<text>` disallowed inside `<clipPath>` and text length charged inside `<use>` budget
    const textInClip = {
      id: "s",
      tag: "svg",
      children: [
        { id: "df", tag: "defs", children: [{ id: "cp", tag: "clipPath", props: { id: "tc" }, children: [{ id: "tx", tag: "text", children: ["hi"] }] }] },
        { id: "rc", tag: "rect", props: { clipPath: "url(#tc)", width: 10, height: 10 } },
      ],
    };
    expect(validateVNodeTree(textInClip, TEST_CATALOG).ok).toBe(false);

    const textUseBomb = {
      id: "s",
      tag: "svg",
      children: [
        { id: "df", tag: "defs", children: [{ id: "tx", tag: "text", props: { id: "bigt" }, children: ["A".repeat(1_000)] }] },
        ...Array.from({ length: 12 }, (_, i) => ({ id: `u_${i}`, tag: "use", props: { href: "#bigt" } })),
      ],
    };
    expect(validateVNodeTree(textUseBomb, TEST_CATALOG).ok).toBe(false);

    // Must-Fix #5 (R5 decision): SVG `strokeDasharray` and `strokeDashoffset` are excluded from `ALLOWED_SVG_PROPS`
    expect(
      validateVNodeTree(
        { id: "s", tag: "svg", children: [{ id: "p", tag: "path", props: { d: "M0 0L10 10", strokeDasharray: "4 2" } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "s", tag: "svg", children: [{ id: "p", tag: "path", props: { d: "M0 0L10 10", strokeDashoffset: "2" } }] },
        TEST_CATALOG,
      ).ok,
    ).toBe(false);

    // PR 2a: card-wide 1,024-char CSS shape budget across multiple `<style>` blocks & inline `style` objects
    const seg200 = `"M0 0${" L1 1".repeat(38)}"`; // ~197 chars inside path(...)
    const fourShapesOk = {
      id: "ok_card",
      tag: "div",
      children: [
        { id: "st1", tag: "style", children: [`.a{clip-path:path(${seg200})}`] },
        { id: "st2", tag: "style", children: [`.b{clip-path:path(${seg200})}`] },
        { id: "d1", tag: "div", props: { style: { clipPath: `path(${seg200})` } } },
        { id: "d2", tag: "div", props: { style: { clipPath: `path(${seg200})` } } },
      ],
    };
    expect(validateVNodeTree(fourShapesOk, TEST_CATALOG).ok).toBe(true);

    const sixShapesStyleBomb = {
      id: "bad_styles",
      tag: "div",
      children: Array.from({ length: 6 }, (_, i) => ({
        id: `st_${i}`,
        tag: "style",
        children: [`.c${i}{clip-path:path(${seg200})}`],
      })),
    };
    expect(validateVNodeTree(sixShapesStyleBomb, TEST_CATALOG).ok).toBe(false);

    const sixShapesInlineBomb = {
      id: "bad_inline",
      tag: "div",
      children: Array.from({ length: 6 }, (_, i) => ({
        id: `d_${i}`,
        tag: "div",
        props: { style: { clipPath: `path(${seg200})` } },
      })),
    };
    expect(validateVNodeTree(sixShapesInlineBomb, TEST_CATALOG).ok).toBe(false);

    // PR 2a R2 (Tenny Should-Fix #2): reserve `ctl_` prefix out of author element IDs so author
    // markup can never collide with catalog `${scopePrefix}ctl_${reactId}` control IDs.
    expect(scopeElementId("sp_1_", "ctl_R_p")).toBeNull();
    expect(scopeElementId("sp_1_", "ctl_0")).toBeNull();
    expect(scopeElementId("sp_1_", "ctlbox")).toBe("sp_1_ctlbox");
    expect(validateVNodeTree({ id: "d", tag: "div", props: { id: "ctl_R_p" } }, TEST_CATALOG).ok).toBe(false);
    expect(validateVNodeTree({ id: "l", tag: "label", props: { htmlFor: "ctl_R_p" } }, TEST_CATALOG).ok).toBe(false);
    expect(validateVNodeTree({ id: "a", tag: "a", props: { href: "#ctl_R_p" } }, TEST_CATALOG).ok).toBe(false);
    expect(validateVNodeTree({ id: "ok", tag: "div", props: { id: "ctlbox" } }, TEST_CATALOG).ok).toBe(true);
    const scopedCtl = scopeCss("#ctl_R_p{color:red} #ctlbox{color:green}", "sp_1_root", "sp_1_");
    expect(scopedCtl.css).not.toContain("ctl_R_p");
    expect(scopedCtl.css).toContain("#sp_1_ctlbox");
  });

});
