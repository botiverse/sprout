import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { SproutRuntime, initEngine } from "@sprout/core";
import { validateVNodeTree } from "@sprout/protocol";
import type { ActorIdentity } from "@sprout/protocol";
import { SproutStaticView } from "@sprout/react/static";
import {
  HOST_VISUAL_COMPONENT_NAMES,
  PIKA_COMPONENT_NAMES,
  RAFT_UI_COMPONENT_NAMES,
  getPlaygroundHostManifest,
  getPlaygroundModulePolicy,
  getSelfCheckCatalogForDs,
} from "../src/shared/hostConfig";
import { buildSystemPrompt } from "../src/server/providers";
import {
  OPEN_REGISTRY,
  PIKA_REGISTRY,
  PikaSurfaceHost,
  RAFT_UI_REGISTRY,
  catalogForDesignSystem,
} from "../src/web/hostRegistries";
import { DEMO_SAMPLES } from "../src/web/samples";

const TEST_ACTOR: ActorIdentity = {
  actorId: "u_test",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

describe("@sprout/playground thin-passthrough host registries (no rule-based catalog)", () => {
  beforeAll(async () => {
    await initEngine();
  });

  it("keeps browser createComponentRegistry() catalogs in 1:1 lockstep with server zero-React passthrough policies", () => {
    for (const ds of ["pika", "raft-ui", "open"] as const) {
      const browserCat = catalogForDesignSystem(ds);
      const serverCat = getSelfCheckCatalogForDs(ds);
      expect(browserCat.version).toBe(serverCat.catalogVersion);
      expect([...browserCat.componentNames].sort()).toEqual(Object.keys(serverCat.catalog).sort());
      for (const visual of HOST_VISUAL_COMPONENT_NAMES) {
        expect(browserCat.componentNames).toContain(visual);
        expect(serverCat.catalog[visual]?.$passthrough).toBe(true);
      }
      expect(browserCat.componentNames).toContain("HostSecretInput");
      expect(serverCat.catalog.HostSecretInput?.$forbidEvents).toBe(true);
      expect(serverCat.catalog.HostSecretInput?.$forbidFormAncestor).toBe(true);
    }

    // Verify zero hand-written prop enum whitelists: every UI component uses universal $passthrough
    for (const name of PIKA_COMPONENT_NAMES) {
      expect(PIKA_REGISTRY.catalog.policy[name]?.$passthrough).toBe(true);
    }
    for (const name of RAFT_UI_COMPONENT_NAMES) {
      expect(RAFT_UI_REGISTRY.catalog.policy[name]?.$passthrough).toBe(true);
    }
    expect(OPEN_REGISTRY.catalog.componentNames).toEqual([
      ...HOST_VISUAL_COMPONENT_NAMES,
      "HostSecretInput",
    ]);
  });

  it("enforces universal protocol security floor ($passthrough blocks type='password' & forbidden props) while passing real library props freely", () => {
    const pwdRes = validateVNodeTree(
      { id: "p1", tag: "Input", props: { type: "password", value: "" } },
      PIKA_REGISTRY.catalog.policy,
    );
    expect(pwdRes.ok).toBe(false);
    expect(pwdRes.diagnostics[0]?.code).toBe("FORBIDDEN_VNODE_PROP");

    const asChildRes = validateVNodeTree(
      { id: "p2", tag: "Button", props: { asChild: true } },
      RAFT_UI_REGISTRY.catalog.policy,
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
      PIKA_REGISTRY.catalog.policy,
    );
    expect(realPikaProps.ok).toBe(true);
  });

  it("renders Pika, Host <ECharts>, <Canvas>, <Mermaid>, non-collapsing Slider, and submit Button cleanly", () => {
    const cat = catalogForDesignSystem("pika");
    const rt = new SproutRuntime({
      messageId: "host_visuals_ssr",
      catalog: cat.policy,
      catalogVersion: cat.version,
      actor: TEST_ACTOR,
      pool: null,
    });
    try {
      const res = rt.updateSource(`
        export const catalogVersion = "pika@1";
        export default function VisualsCheck() {
          return (
            <Card title="Thin Passthrough Check" size="small">
              <Flex vertical size="small">
                <ECharts option={{ xAxis: { type: "category", data: ["A"] }, yAxis: { type: "value" }, series: [{ type: "bar", data: [10] }] }} height={240} />
                <Canvas width={320} height={180} background="#0f172a" draw={[{ op: "circle", x: 50, y: 50, r: 20, fill: "#38bdf8" }]} />
                <Mermaid code="flowchart LR\\nA-->B" />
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
            catalog: cat,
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
      const cat = catalogForDesignSystem(sample.designSystem);
      const rt = new SproutRuntime({
        messageId: `sample_${sample.id}`,
        catalog: cat.policy,
        catalogVersion: cat.version,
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
});
