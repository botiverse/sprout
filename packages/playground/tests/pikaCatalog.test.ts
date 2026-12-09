import { createElement } from "react";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SproutRuntime, initEngine } from "@sprout/core";
import { validateVNodeTree } from "@sprout/protocol";
import type { ActorIdentity } from "@sprout/protocol";
import { SproutStaticView } from "@sprout/react/static";
import { PIKA_COMPONENT_NAMES, buildSystemPrompt } from "../src/server/providers";
import {
  PIKA_COMPONENTS,
  PIKA_V2_CATALOG,
  PIKA_V2_POLICY,
  PikaSurfaceHost,
  catalogForDesignSystem,
} from "../src/web/pikaCatalog";
import { DEMO_SAMPLES } from "../src/web/samples";

const TEST_ACTOR: ActorIdentity = {
  actorId: "u_test",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

describe("@sprout/playground Pika 0.1.0 catalog & migration", () => {
  beforeAll(async () => {
    await initEngine();
  });

  it("keeps PIKA_COMPONENT_NAMES, PIKA_V2_POLICY, and PIKA_COMPONENTS in lockstep", () => {
    expect(Object.keys(PIKA_V2_POLICY)).toEqual([...PIKA_COMPONENT_NAMES]);
    expect(Object.keys(PIKA_COMPONENTS)).toEqual([...PIKA_COMPONENT_NAMES]);
  });

  it("validates Pika 0.1.0 Tabs types (soft/line/card), Rate disabled, Code props, and rejects removed props", () => {
    for (const tabType of ["soft", "line", "card"]) {
      const okRes = validateVNodeTree(
        { id: "r", tag: "Tabs", props: { defaultValue: "a", type: tabType }, children: [] },
        PIKA_V2_POLICY,
      );
      expect(okRes.ok).toBe(true);
    }

    for (const legacyTabType of ["bar", "segment"]) {
      const badRes = validateVNodeTree(
        { id: "r", tag: "Tabs", props: { defaultValue: "a", type: legacyTabType }, children: [] },
        PIKA_V2_POLICY,
      );
      expect(badRes.ok).toBe(false);
      expect(badRes.diagnostics[0]?.code).toBe("INVALID_VNODE_PROP_VALUE");
    }

    const rateRes = validateVNodeTree(
      { id: "r", tag: "Rate", props: { value: 4, count: 5, disabled: true, allowHalf: true } },
      PIKA_V2_POLICY,
    );
    expect(rateRes.ok).toBe(true);

    const codeOk = validateVNodeTree(
      {
        id: "r",
        tag: "Code",
        props: { code: "const x = 1;", language: "ts", showLineNumbers: true, copyable: false },
      },
      PIKA_V2_POLICY,
    );
    expect(codeOk.ok).toBe(true);

    const codeLineAnchorsBlocked = validateVNodeTree(
      { id: "r", tag: "Code", props: { code: "x", lineAnchors: true } },
      PIKA_V2_POLICY,
    );
    expect(codeLineAnchorsBlocked.ok).toBe(false);
    expect(codeLineAnchorsBlocked.diagnostics[0]?.code).toBe("UNDECLARED_VNODE_PROP");
  });

  it("migrates Checkbox to Pika 0.1.0 onUpdateChecked while forwarding both onUpdateChecked and onCheckedChange", () => {
    const onUpdateChecked = vi.fn();
    const onCheckedChange = vi.fn();
    const onUpdateValue = vi.fn();
    const onChange = vi.fn();

    type CheckboxElement = ReactElement<{
      checked?: boolean;
      onUpdateChecked?: (next: boolean) => void;
      onCheckedChange?: unknown;
    }>;

    let captured: CheckboxElement | null = null;
    function CheckboxProbe(): CheckboxElement {
      const PikaCheckbox = PIKA_COMPONENTS.Checkbox as (props: Record<string, unknown>) => CheckboxElement;
      captured = PikaCheckbox({
        checked: false,
        onUpdateChecked,
        onCheckedChange,
        onUpdateValue,
        onChange,
        children: "Accept",
      });
      return captured;
    }

    const html = renderToStaticMarkup(
      createElement(PikaSurfaceHost, { themeMode: "dark" }, createElement(CheckboxProbe)),
    );

    expect(captured).not.toBeNull();
    expect(captured!.props.checked).toBe(false);
    expect(typeof captured!.props.onUpdateChecked).toBe("function");
    expect(captured!.props.onCheckedChange).toBeUndefined();

    captured!.props.onUpdateChecked!(true);
    expect(onUpdateChecked).toHaveBeenCalledWith(true);
    expect(onCheckedChange).toHaveBeenCalledWith(true);
    expect(onUpdateValue).toHaveBeenCalledWith(true);
    expect(onChange).toHaveBeenCalledWith({ $event: { type: "change", checked: true, value: "true" } });

    expect(html).toContain('data-p-theme-mode="dark"');
    expect(html).toContain("--pw-alias-bg-panel");
    expect(html).not.toContain("--pw-alias-bg-card");
    expect(html).toContain("p-checkbox");
    expect(html).not.toContain("onCheckedChange");
  });

  it("compiles and renders Pika 0.1.0 sample and components cleanly through SproutRuntime + SproutStaticView", () => {
    const pikaSample = DEMO_SAMPLES.find((s) => s.id === "pika-poll")!;
    expect(pikaSample).toBeDefined();

    const sampleRt = new SproutRuntime({
      messageId: "msg_sample",
      catalog: PIKA_V2_POLICY,
      catalogVersion: "pika@1",
      actor: TEST_ACTOR,
    });
    try {
      const sampleRes = sampleRt.updateSource(pikaSample.source);
      expect(sampleRes.error).toBeUndefined();
      expect(sampleRes.diagnostics).toEqual([]);
      expect(sampleRes.frame).not.toBeNull();
    } finally {
      sampleRt.dispose();
    }

    const kitchenSinkSource = `export const catalogVersion = "pika@1";
export default function PikaV010Card() {
  const [checked, setChecked] = useState(true);
  const [legacyChecked, setLegacyChecked] = useState(false);
  const [tab, setTab] = useState("overview");
  return (
    <Card title="Pika 0.1.0 Check" size="small" bordered>
      <Stack gap="sm" align="flex-start">
        <Row gap="sm" justify="between" align="center">
          <Badge value={3} type="accent" />
          <Separator vertical />
          <Separator orientation="vertical" dashed />
          <Checkbox checked={checked} onUpdateChecked={setChecked}>Agree</Checkbox>
          <Checkbox checked={legacyChecked} onCheckedChange={setLegacyChecked}>Legacy</Checkbox>
          <Rate value={4} count={5} disabled size="small" />
        </Row>
        <Tabs value={tab} type="soft" size="small" onUpdateValue={setTab}>
          <TabsList justify="start">
            <Tab value="overview">Overview</Tab>
            <Tab value="code">Code</Tab>
          </TabsList>
          <TabPanel value="overview">
            <Flex align="flex-end" justify="space-between" size="small">
              <Input value="ready" size="tiny" clearable />
              <Kbd keys={["Ctrl", "K"]} size="small" />
            </Flex>
          </TabPanel>
          <TabPanel value="code" keepMounted>
            <Code code="const version = '0.1.0';" language="ts" copyable={false} />
          </TabPanel>
        </Tabs>
      </Stack>
    </Card>
  );
}`;

    const rt = new SproutRuntime({
      messageId: "msg_kitchen",
      catalog: PIKA_V2_POLICY,
      catalogVersion: "pika@1",
      actor: TEST_ACTOR,
    });
    try {
      const mounted = rt.updateSource(kitchenSinkSource);
      expect(mounted.error).toBeUndefined();
      expect(mounted.diagnostics).toEqual([]);
      expect(mounted.frame).not.toBeNull();

      const markup = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          { themeMode: "light" },
          createElement(SproutStaticView, {
            frame: mounted.frame,
            catalog: PIKA_V2_CATALOG,
            readOnly: true,
            theme: "light",
          }),
        ),
      );

      expect(markup).toContain("p-card");
      expect(markup).toContain("p-tabs--soft");
      expect(markup).toContain("p-checkbox");
      expect(markup).toContain("p-rate--disabled");
      expect(markup).toContain("p-separator--vertical");
      expect(markup).toContain("p-flex--align-start");
      expect(markup).toContain("p-flex--align-end");
      expect(markup).toContain("p-flex--justify-space-between");
      expect(markup).toContain("p-code");
      expect(markup).toContain("p-kbd");
    } finally {
      rt.dispose();
    }
  });

  it("documents Pika 0.1.0 props in buildSystemPrompt('pika')", () => {
    const prompt = buildSystemPrompt("pika");
    expect(prompt).toContain("onUpdateChecked");
    expect(prompt).not.toContain("onCheckedChange");
    expect(prompt).toContain('type="soft"|"line"|"card"');
  });

  it("P0-17: blocks type='password' in Pika Input policy and verifies all DEMO_SAMPLES compile & render cleanly", () => {
    const pwdRes = validateVNodeTree(
      { id: "p1", tag: "Input", props: { type: "password", value: "" } },
      PIKA_V2_POLICY,
    );
    expect(pwdRes.ok).toBe(false);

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
        const res = rt.updateSource(sample.source);
        expect(res.error, `sample ${sample.id} error`).toBeUndefined();
        expect(res.frame, `sample ${sample.id} frame`).not.toBeNull();
      } finally {
        rt.dispose();
      }
    }
  });

  it("accepts natural LLM layout, accessibility, tag, string-badge, and muted-text props with zero PROP_DROPPED", () => {
    const src = `export const catalogVersion = "pika@1";
export default function NaturalPropsCard() {
  return (
    <Card title="Natural Props">
      <Stack gap={12}>
        <Flex gap={8} wrap="wrap" align="center" justify="space-between">
          <Tag type="success" size="small">Live</Tag>
          <Badge value="0 votes" type="primary" />
          <Text type="muted" size="sm">Secondary helper</Text>
          <Button aria-label="Move up" title="Up" onClick={() => {}}>Up</Button>
        </Flex>
        <Row gap="tiny" wrap="wrap">
          <Text type="secondary">Note</Text>
        </Row>
        <Grid cols={2} gap={12}>
          <div>A</div>
          <div>B</div>
        </Grid>
      </Stack>
    </Card>
  );
}`;
    const rt = new SproutRuntime({
      messageId: "natural_props",
      catalog: PIKA_V2_POLICY,
      catalogVersion: "pika@1",
      actor: TEST_ACTOR,
      pool: null,
    });
    try {
      const res = rt.updateSource(src);
      expect(res.error).toBeUndefined();
      expect(res.diagnostics).toEqual([]);
      expect(res.frame).not.toBeNull();
      const html = renderToStaticMarkup(
        createElement(
          PikaSurfaceHost,
          {},
          createElement(SproutStaticView, {
            frame: res.frame!,
            catalog: PIKA_V2_CATALOG,
            readOnly: true,
          }),
        ),
      );
      expect(html).toContain("aria-label=\"Move up\"");
      expect(html).toContain("0 votes");
      expect(html).toContain("Live");
    } finally {
      rt.dispose();
    }
  });

  it("defaults Pika Button without onClick to type='submit' for <form onSubmit> while keeping onClick buttons type='button'", () => {
    const PikaBtn = PIKA_COMPONENTS.Button as (props: Record<string, unknown>) => ReactElement;
    const html = renderToStaticMarkup(
      createElement(
        PikaSurfaceHost,
        {},
        createElement(
          "form",
          {},
          createElement(PikaBtn, { type: "default", onClick: vi.fn() }, "Select"),
          createElement(PikaBtn, { type: "primary" }, "Add Task"),
          createElement(PikaBtn, { type: "primary", attrType: "button" }, "Explicit"),
        ),
      ),
    );
    const buttons = html.match(/<button[\s\S]*?<\/button>/g) ?? [];
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toContain('type="button"');
    expect(buttons[0]).toContain("Select");
    expect(buttons[1]).toContain('type="submit"');
    expect(buttons[1]).toContain("Add Task");
    expect(buttons[2]).toContain('type="button"');
    expect(buttons[2]).toContain("Explicit");
  });
});
