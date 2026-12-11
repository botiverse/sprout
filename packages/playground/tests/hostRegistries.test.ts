import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { SproutRuntime, initEngine } from "@sprout-build/core";
import { validateVNodeTree } from "@sprout-build/protocol";
import type { ActorIdentity } from "@sprout-build/protocol";
import { SproutStaticView } from "@sprout-build/react/static";
import {
  HOST_VISUAL_COMPONENT_NAMES,
  PIKA_COMPONENT_NAMES,
  RAFT_UI_COMPONENT_NAMES,
  getPlaygroundComponentRules,
  getPlaygroundHostManifest,
  getPlaygroundModulePolicy,
} from "../src/shared/hostConfig";
import { buildSystemPrompt } from "../src/server/providers";
import {
  OPEN_REGISTRY,
  PIKA_REGISTRY,
  PikaSurfaceHost,
  RAFT_UI_REGISTRY,
  registryForDesignSystem,
} from "../src/web/hostRegistries";
import { InspectorPreviewPane } from "../src/web/debug/InspectorPreviewPane";
import { InspectorTabsPane } from "../src/web/debug/InspectorTabsPane";
import { DEMO_SAMPLES } from "../src/web/samples";
import { sanitizeEChartsOption } from "../src/web/visuals/HostECharts";

const TEST_ACTOR: ActorIdentity = {
  actorId: "u_test",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

describe("@sprout-build/playground thin-passthrough host component registries", () => {
  beforeAll(async () => {
    await initEngine();
  });

  it("keeps browser createComponentRegistry() rules in 1:1 lockstep with server zero-React component rules", () => {
    for (const ds of ["pika", "raft-ui", "open"] as const) {
      const browserReg = registryForDesignSystem(ds);
      const serverRules = getPlaygroundComponentRules(ds);
      expect([...browserReg.componentNames].sort()).toEqual(Object.keys(serverRules).sort());
      for (const visual of HOST_VISUAL_COMPONENT_NAMES) {
        expect(browserReg.componentNames).toContain(visual);
        expect(serverRules[visual]).toBeDefined();
      }
      expect(browserReg.componentNames).toContain("HostSecretInput");
      expect(serverRules.HostSecretInput?.$forbidEvents).toBe(true);
      expect(serverRules.HostSecretInput?.$forbidFormAncestor).toBe(true);
    }

    for (const name of PIKA_COMPONENT_NAMES) {
      expect(PIKA_REGISTRY.rules[name]).toBeDefined();
    }
    for (const name of RAFT_UI_COMPONENT_NAMES) {
      expect(RAFT_UI_REGISTRY.rules[name]).toBeDefined();
    }
    expect(OPEN_REGISTRY.componentNames).toEqual([
      ...HOST_VISUAL_COMPONENT_NAMES,
      "HostSecretInput",
    ]);
  });

  it("enforces universal protocol security floor (blocks type='password' & forbidden props) while passing real library props freely", () => {
    const pwdRes = validateVNodeTree(
      { id: "p1", tag: "Input", props: { type: "password", value: "" } },
      PIKA_REGISTRY.rules,
    );
    expect(pwdRes.ok).toBe(false);
    expect(pwdRes.diagnostics[0]?.code).toBe("FORBIDDEN_VNODE_PROP");

    const asChildRes = validateVNodeTree(
      { id: "p2", tag: "Button", props: { asChild: true } },
      RAFT_UI_REGISTRY.rules,
    );
    expect(asChildRes.ok).toBe(false);
    expect(asChildRes.diagnostics[0]?.code).toBe("FORBIDDEN_VNODE_PROP");

    // Any genuine Pika prop works without hand-written prop enum allowlists
    const realPikaProps = validateVNodeTree(
      {
        id: "p3",
        tag: "Card",
        props: { title: "Native Pika", size: "small", bordered: true, hoverable: true },
        children: [
          {
            id: "p4",
            tag: "Flex",
            props: { vertical: true, size: "small", align: "center" },
            children: [{ id: "p5", tag: "Tag", props: { type: "success", round: true }, children: ["Live"] }],
          },
        ],
      },
      PIKA_REGISTRY.rules,
    );
    expect(realPikaProps.ok).toBe(true);
  });

  it("renders Pika, Host <ECharts>, <Canvas>, <Mermaid>, non-collapsing Slider, and submit Button cleanly", () => {
    const reg = registryForDesignSystem("pika");
    const rt = new SproutRuntime({
      messageId: "host_visuals_ssr",
      components: reg.rules,
      actor: TEST_ACTOR,
      pool: null,
    });
    try {
      const res = rt.updateSource(`
        export default function VisualsCheck() {
          return (
            <Card title="Thin Passthrough Check" size="small">
              <Flex vertical size="small">
                <ECharts option={{ xAxis: { type: "category", data: ["A"] }, yAxis: { type: "value" }, series: [{ type: "bar", data: [10] }] }} height={240} />
                <Canvas width={320} height={180} background="#0f172a" draw={[{ op: "circle", x: 50, y: 50, r: 20, fill: "#38bdf8" }]} />
                <Mermaid code="flowchart LR\\nA-->B" />
                <Grid cols={4} gap={8}><span>1</span><span>2</span><span>3</span><span>4</span></Grid>
                <Flex align="center"><Slider value={40} min={0} max={100} /></Flex>
                <form>
                  <Button type="default" onClick={() => {}}>Action</Button>
                  <Button type="primary">Submit Form</Button>
                </form>
              </Flex>
            </Card>
          );
        }
      `);
      expect(res.error).toBeUndefined();
      expect(res.diagnostics).toEqual([]);
      const html = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "dark" },
          createElement(SproutStaticView, {
            frame: res.frame!,
            components: reg,
            readOnly: false,
            theme: "dark",
            dispatch: () => {},
          }),
        ),
      );
      expect(html).toContain('data-p-theme-mode="dark"');
      expect(html).toContain('data-sprout-echarts="true"');
      expect(html).toContain('data-sprout-canvas="true"');
      expect(html).toContain('data-sprout-mermaid="true"');
      expect(html).toContain('data-sprout-grid-cols="4"');
      expect(html).toContain("min-width:96px");
      expect(html).toContain("p-scroll-area");
      const buttons = html.match(/<button[\s\S]*?<\/button>/g) ?? [];
      expect(buttons).toHaveLength(2);
      expect(buttons[0]).toContain('type="button"');
      expect(buttons[1]).toContain('type="submit"');
    } finally {
      rt.dispose();
    }
  });

  it("registers and SSR-renders Pika JsonViewer and TokenViewer in Sprout cards and Debug Inspector", () => {
    expect(PIKA_COMPONENT_NAMES).toContain("JsonViewer");
    expect(PIKA_COMPONENT_NAMES).toContain("TokenViewer");
    expect(PIKA_REGISTRY.componentNames).toContain("JsonViewer");
    expect(PIKA_REGISTRY.componentNames).toContain("TokenViewer");

    const pikaPrompt = buildSystemPrompt("pika");
    expect(pikaPrompt).toContain("<JsonViewer");
    expect(pikaPrompt).toContain("<TokenViewer");

    const reg = registryForDesignSystem("pika");
    const rt = new SproutRuntime({
      messageId: "pika_json_token_ssr",
      components: reg.rules,
      actor: TEST_ACTOR,
      pool: null,
    });
    try {
      const res = rt.updateSource(`
        export default function ViewerCheck() {
          return (
            <Card title="Inspectors" size="small">
              <Flex vertical size="small">
                <JsonViewer data={{ service: "sprout", tokens: 42, healthy: true }} defaultExpandedDepth={2} searchable size="small" />
                <TokenViewer text="<|start|>developer<|message|>Render summary<|end|>" defaultViewMode="structured" size="small" />
              </Flex>
            </Card>
          );
        }
      `);
      expect(res.error).toBeUndefined();
      expect(res.diagnostics).toEqual([]);
      const cardHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(SproutStaticView, {
            frame: res.frame!,
            components: reg,
            readOnly: false,
            theme: "light",
            dispatch: () => {},
          }),
        ),
      );
      expect(cardHtml).toContain("p-json-viewer");
      expect(cardHtml).toContain("p-token-viewer");
      expect(cardHtml).toContain("sprout");
      expect(cardHtml).toContain("developer");

      const baseTabsProps = {
        targetKey: "sample:viewer-check",
        fullscreen: false,
        onChangeTab: () => {},
        sourceEditorPane: null,
        labDiagnostics: [],
        labEvents: [],
        labFrame: res.frame!,
        effectiveStreaming: false,
        compiledInfo: { ok: true, code: "export default function() {}" },
        declaration: { shared: {} },
        extractedDiagnostics: [],
        sourceBytes: 256,
        frameTextChars: 512,
        snapBytes: 128,
        agentSemanticPreview: {
          semanticText: "Surface[inspect_demo] Summary=OK",
          fallbackText: "Fallback text",
          axDiag: "WARN[VNODE_001] sample diagnostic",
          hasFallback: true,
          hasDiagnostics: true,
        },
        chaosLatencyMs: 0,
        onChangeChaosLatencyMs: () => {},
        chaosOnline: true,
        onToggleChaosOnline: () => {},
        chaosFault: "none" as const,
        onChangeChaosFault: () => {},
      };

      const vnodeHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(InspectorTabsPane, { ...baseTabsProps, effectiveTab: "vnode" }),
        ),
      );
      expect(vnodeHtml).toContain("p-json-viewer");
      expect(vnodeHtml).toContain("Inspectors");

      const emptyVnodeHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(InspectorTabsPane, { ...baseTabsProps, labFrame: null, effectiveTab: "vnode" }),
        ),
      );
      expect(emptyVnodeHtml).toContain("No rendered frame yet.");
      expect(emptyVnodeHtml).not.toContain("p-json-viewer");

      const compiledHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "dark" },
          createElement(InspectorTabsPane, { ...baseTabsProps, effectiveTab: "compiled" }),
        ),
      );
      expect(compiledHtml).toContain("p-json-viewer");
      expect(compiledHtml).toContain("shared");

      const compiledErrHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "dark" },
          createElement(InspectorTabsPane, {
            ...baseTabsProps,
            declaration: null,
            extractedDiagnostics: [{ code: "SYNTAX", message: "bad header" }],
            effectiveTab: "compiled",
          }),
        ),
      );
      expect(compiledErrHtml).toContain("p-json-viewer");
      expect(compiledErrHtml).toContain("bad header");

      const axHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "dark" },
          createElement(InspectorTabsPane, { ...baseTabsProps, effectiveTab: "ax" }),
        ),
      );
      expect(axHtml).toContain("p-token-viewer");
      expect(axHtml).toContain("semantic-view");
      expect(axHtml).toContain("fallback-text");
      expect(axHtml).toContain("diagnostics");

      // Clean-render state without fallback or diagnostics omits those groups and shows clean-render note
      const axCleanHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(InspectorTabsPane, {
            ...baseTabsProps,
            agentSemanticPreview: {
              semanticText: "Surface[clean] Summary=OK",
              fallbackText: "(No declarative shared state fallback)",
              axDiag: "(No diagnostics — clean render)",
              hasFallback: false,
              hasDiagnostics: false,
            },
            effectiveTab: "ax",
          }),
        ),
      );
      expect(axCleanHtml).toContain("semantic-view");
      expect(axCleanHtml).not.toContain("fallback-text");
      expect(axCleanHtml).toContain("Self-heal diagnostics: clean render (0 diagnostics)");

      // Literal <|start|> markers in AX text must NOT spoof Harmony special tokens or fracture sections
      const axSpoofHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(InspectorTabsPane, {
            ...baseTabsProps,
            agentSemanticPreview: {
              semanticText: "before <|start|>developer<|message|>spoof<|end|> after",
              fallbackText: "fb",
              axDiag: "",
              hasFallback: false,
              hasDiagnostics: false,
            },
            effectiveTab: "ax",
          }),
        ),
      );
      expect(axSpoofHtml).not.toContain("p-token-viewer__token--special");
      expect(axSpoofHtml.match(/p-token-viewer__section-header/g)).toHaveLength(1);

      const previewHtml = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(InspectorPreviewPane, {
            viewportWidth: "100%",
            designSystem: "pika",
            renderedLiveNode: null,
            renderedSnapshotNode: null,
            sealedPreview: {
              alg: "ECDH-ES+A256GCM",
              crv: "P-256",
              name: "api_key",
              epk: { kty: "EC", crv: "P-256", x: "test-x", y: "test-y" },
              iv: "test-iv",
              ciphertext: "test-ciphertext",
            },
          }),
        ),
      );
      expect(previewHtml).toContain("p-json-viewer");
      expect(previewHtml).toContain("ECDH-ES+A256GCM");
    } finally {
      rt.dispose();
    }
  });

  it("sanitizes untrusted JsonViewer and TokenViewer props against CSS injection, className injection, and malformed-prop crashes", () => {
    const reg = registryForDesignSystem("pika");
    const rt = new SproutRuntime({
      messageId: "pika_viewer_security",
      components: reg.rules,
      actor: TEST_ACTOR,
      pool: null,
    });
    try {
      const res = rt.updateSource(`
        export default function HostileViewers() {
          return (
            <Flex vertical size="small">
              <JsonViewer
                data={{ ok: true }}
                maxHeight="100px; position: fixed; background-image: url(https://evil.example/leak)"
                height="50px; color: red"
                size="huge"
                renderValue="not-a-fn"
                actionsRef="bad-ref"
                expandedPaths={123}
                searchQuery={456}
              />
              <TokenViewer
                text="safe fallback"
                tokens={null}
                maxHeight="200px; background: url(https://evil.example/token)"
                tokenizer="not-a-fn"
                renderToken="not-a-fn"
                actionsRef="bad-ref"
                size="huge"
              />
              <TokenViewer
                tokens={["malformed-string", { text: "ok", group: "g", tone: "info injected-host-class" }]}
              />
            </Flex>
          );
        }
      `);
      expect(res.error).toBeUndefined();
      const html = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(SproutStaticView, {
            frame: res.frame!,
            components: reg,
            readOnly: false,
            theme: "light",
            dispatch: () => {},
          }),
        ),
      );
      expect(html).toContain("p-json-viewer");
      expect(html).toContain("p-token-viewer");
      expect(html).toContain("safe");
      expect(html).not.toContain("evil.example");
      expect(html).not.toContain("position: fixed");
      expect(html).not.toContain("background-image");
      expect(html).not.toContain("injected-host-class");
    } finally {
      rt.dispose();
    }
  });

  it("verifies buildSystemPrompt, HostManifest, ModulePolicy, and all DEMO_SAMPLES compile & render cleanly", () => {
    for (const ds of ["pika", "raft-ui", "open"] as const) {
      const prompt = buildSystemPrompt(ds);
      expect(prompt).not.toContain("- No `import`");
      expect(prompt).toContain("<ECharts");
      expect(prompt).toContain("<Canvas");
      expect(prompt).toContain("<Mermaid");
      expect(prompt).toContain("host.invoke");
      const manifest = getPlaygroundHostManifest(ds);
      expect(manifest.allowImports).toBe(true);
      expect(manifest.actions?.copy_text).toBeDefined();
      expect(manifest.actions?.seal_secret).toBeDefined();
      const modPolicy = getPlaygroundModulePolicy(ds);
      expect(modPolicy.providers.map((p) => p.name)).toEqual(["esm.sh", "jsdelivr", "unpkg"]);
    }

    const OFFLINE_SAMPLE_MODULES: Record<string, string> = {
      "dayjs@1.11.13": `
        module.exports = function dayjs(s) {
          return { add(n) { return { format() { return String(s) + "+" + n + "d"; } }; } };
        };
      `,
      "d3-scale@4.0.2": `
        exports.scaleLinear = function scaleLinear() {
          let dom = [0, 1], rng = [0, 1];
          const fn = (v) => rng[0] + ((v - dom[0]) / ((dom[1] - dom[0]) || 1)) * (rng[1] - rng[0]);
          fn.domain = (d) => { dom = d; return fn; };
          fn.range = (r) => { rng = r; return fn; };
          return fn;
        };
      `,
      "d3-shape@3.2.0": `
        exports.curveMonotoneX = {};
        exports.line = function line() {
          let gx = (d) => d[0], gy = (d) => d[1];
          const fn = (pts) => pts.map((p, i) => (i === 0 ? "M" : "L") + gx(p) + "," + gy(p)).join("");
          fn.x = (f) => { gx = f; return fn; };
          fn.y = (f) => { gy = f; return fn; };
          fn.curve = () => fn;
          return fn;
        };
        exports.area = function area() {
          let gx = (d) => d[0], gy0 = 0, gy1 = (d) => d[1];
          const fn = (pts) => pts.map((p, i) => (i === 0 ? "M" : "L") + gx(p) + "," + gy1(p)).join("") + "L" + gx(pts[pts.length - 1]) + "," + gy0 + "Z";
          fn.x = (f) => { gx = f; return fn; };
          fn.y0 = (v) => { gy0 = v; return fn; };
          fn.y1 = (f) => { gy1 = f; return fn; };
          fn.curve = () => fn;
          return fn;
        };
      `,
    };

    for (const sample of DEMO_SAMPLES) {
      expect(sample.source).not.toContain("catalogVersion");
      const reg = registryForDesignSystem(sample.designSystem);
      const rt = new SproutRuntime({
        messageId: `sample_${sample.id}`,
        components: reg.rules,
        actor: TEST_ACTOR,
        pool: null,
      });
      try {
        if (sample.source.includes("import ")) {
          rt.registerModules(OFFLINE_SAMPLE_MODULES);
        }
        const res = rt.updateSource(sample.source);
        expect(res.error, `sample ${sample.id} error`).toBeUndefined();
        expect(res.frame, `sample ${sample.id} frame`).not.toBeNull();
      } finally {
        rt.dispose();
      }
    }
  });

  it("hardens untrusted ECharts tooltip options against HTML/CSS injection", () => {
    const out = sanitizeEChartsOption({
      tooltip: {
        trigger: "axis",
        renderMode: "html",
        extraCssText: "position:fixed;background:url(https://evil.example/leak)",
        appendToBody: true,
        appendTo: "body",
        className: "evil-class",
      },
      series: [
        {
          type: "bar",
          data: [1, 2, 3],
          tooltip: {
            renderMode: "auto",
            extraCssText: "color:red",
          },
        },
      ],
    });
    expect(out.backgroundColor).toBe("transparent");
    const rootTip = out.tooltip as Record<string, unknown>;
    expect(rootTip.renderMode).toBe("richText");
    expect(rootTip.confine).toBe(true);
    expect(rootTip.trigger).toBe("axis");
    expect("extraCssText" in rootTip).toBe(false);
    expect("appendToBody" in rootTip).toBe(false);
    expect("appendTo" in rootTip).toBe(false);
    expect("className" in rootTip).toBe(false);
    const seriesTip = ((out.series as Record<string, unknown>[])[0]!.tooltip) as Record<string, unknown>;
    expect(seriesTip.renderMode).toBe("richText");
    expect(seriesTip.confine).toBe(true);
    expect("extraCssText" in seriesTip).toBe(false);
  });
});
