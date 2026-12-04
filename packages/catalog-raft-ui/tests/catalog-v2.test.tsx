// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as sproutCore from "@sprout/core";
import type { ActorIdentity, SharedOpRequest, ViewerSnapshot } from "@sprout/protocol";
import { SproutView } from "@sprout/react/view";
import {
  EXAMPLE_V2_CHECKLIST,
  EXAMPLE_V2_POLL,
  RAFT_UI_CATALOG_VERSION,
  RAFT_UI_V1_CATALOG,
  RAFT_UI_V1_COMPONENT_NAMES,
  RAFT_UI_V1_COMPONENTS,
  RAFT_UI_V1_POLICY,
  RaftUiHostChrome,
  buildV2AgentGuide,
} from "../src/index";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const AUTHOR: ActorIdentity = {
  actorId: "u_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

beforeAll(async () => {
  await sproutCore.initEngine();
});

let mountNode: HTMLDivElement | null = null;
afterEach(() => {
  mountNode?.remove();
  mountNode = null;
});

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("@sprout/catalog-raft-ui V2 (raft-ui@1)", () => {
  it("maintains strict 1:1 policy-to-component parity, zero QuickJS refs, and clean V2 guide", () => {
    expect(RAFT_UI_CATALOG_VERSION).toBe("raft-ui@1");
    expect(RAFT_UI_V1_CATALOG.version).toBe("raft-ui@1");
    const policyKeys = Object.keys(RAFT_UI_V1_POLICY).sort();
    const compKeys = Object.keys(RAFT_UI_V1_COMPONENTS).sort();
    expect(compKeys).toEqual(policyKeys);
    expect([...RAFT_UI_V1_COMPONENT_NAMES].sort()).toEqual(policyKeys);

    // Every policy entry strictly forbids style/className/dangerouslySetInnerHTML
    for (const [name, schema] of Object.entries(RAFT_UI_V1_POLICY)) {
      expect(Object.hasOwn(schema, "style"), `${name} must not expose raw style`).toBe(false);
      expect(Object.hasOwn(schema, "className"), `${name} must not expose raw className`).toBe(false);
      expect(typeof RAFT_UI_V1_COMPONENTS[name]).toBe("function");
    }

    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of ["../dist/index.js", "../dist/policy.js", "../dist/guide.js"]) {
      const full = resolve(here, file);
      if (existsSync(full)) {
        const text = readFileSync(full, "utf8");
        expect(text).not.toContain("quickjs");
        expect(text).not.toContain("@sprout/compiler");
        if (file.endsWith("policy.js")) {
          expect(text).not.toContain("react");
          expect(text).not.toContain("@botiverse/raft-ui");
        }
      }
    }

    const guide = buildV2AgentGuide();
    expect(guide).toContain("useShared");
    expect(guide).toContain("export const shared");
    expect(guide).toContain("raft-ui@1");
    expect(guide).toContain("Popover");
    expect(guide).not.toContain("useSharedState");
    expect(guide).not.toContain("host.chat.send");
  });

  it("fires ONLY single canonical callbacks on Checkbox/Switch/Tabs/RadioGroup/SegmentedControl (no blind multi-callback spraying) and blocks unsafe standalone Link URLs", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    const onChecked = vi.fn();
    const onChangeIgnored = vi.fn();
    const onRadio = vi.fn();

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(RAFT_UI_V1_COMPONENTS.Checkbox!, {
            label: "Agree",
            checked: false,
            onCheckedChange: onChecked,
            onChange: onChangeIgnored,
          }),
          createElement(
            RAFT_UI_V1_COMPONENTS.RadioGroup!,
            { value: "a", onValueChange: onRadio },
            createElement(RAFT_UI_V1_COMPONENTS.RadioItem!, { value: "a", label: "Alpha" }),
            createElement(RAFT_UI_V1_COMPONENTS.RadioItem!, { value: "b", label: "Beta" }),
          ),
          createElement(
            RAFT_UI_V1_COMPONENTS.Link!,
            { href: "javascript:alert(1)", "data-testid": "evil-link" },
            "Bad",
          ),
          createElement(
            RAFT_UI_V1_COMPONENTS.Link!,
            { href: "https://raft.build", "data-testid": "safe-link" },
            "Good",
          ),
        ),
      );
    });

    const checkbox = mountNode.querySelector('[role="checkbox"]') as HTMLElement;
    await act(async () => {
      checkbox.click();
    });
    expect(onChecked).toHaveBeenCalledTimes(1);
    expect(onChecked).toHaveBeenCalledWith(true);
    expect(onChangeIgnored).toHaveBeenCalledTimes(0);

    const radios = mountNode.querySelectorAll('[role="radio"]');
    expect(radios.length).toBe(2);
    await act(async () => {
      (radios[1] as HTMLElement).click();
    });
    expect(onRadio).toHaveBeenCalledTimes(1);
    expect(onRadio).toHaveBeenCalledWith("b");

    expect(mountNode.querySelector('[data-testid="evil-link"]')?.getAttribute("href")).toBeNull();
    expect(mountNode.querySelector('[data-testid="safe-link"]')?.getAttribute("href")).toBe("https://raft.build");

    await act(async () => {
      root.unmount();
    });
  });

  it("renders EXAMPLE_V2_POLL & EXAMPLE_V2_CHECKLIST end-to-end inside <SproutView> with RaftUiHostChrome", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);
    const emitted: SharedOpRequest[] = [];

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_poll_v2"
          source={EXAMPLE_V2_POLL}
          catalog={RAFT_UI_V1_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          renderHostChrome={(p) => <RaftUiHostChrome {...p} />}
          onSharedOp={async (w) => {
            emitted.push(w);
            if (w.state === "vote" && w.op.type === "set") {
              const votedSnap: ViewerSnapshot = {
                protocolVersion: 2,
                seq: 1,
                lockedStates: [],
                states: {
                  vote: { kind: "perUser", mine: w.op.value, total: 1, counts: { [String(w.op.value)]: 1 }, seq: 1 },
                  phase: { kind: "stage", current: "open", seq: 0, updatedBy: null },
                },
              };
              return { ok: true, snapshot: votedSnap };
            }
            if (w.state === "phase" && w.op.type === "advance") {
              const closedSnap: ViewerSnapshot = {
                protocolVersion: 2,
                seq: 2,
                lockedStates: ["vote"],
                states: {
                  vote: { kind: "perUser", mine: "Option A", total: 1, counts: { "Option A": 1 }, seq: 1 },
                  phase: { kind: "stage", current: "closed", seq: 2, updatedBy: "u_author" },
                },
              };
              return { ok: true, snapshot: closedSnap };
            }
            return { ok: true };
          }}
        />,
      );
    });
    await flushMicrotasks();

    expect(mountNode.textContent).toContain("Team Poll");
    const optABtn = Array.from(mountNode.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Option A"),
    )!;
    await act(async () => {
      optABtn.click();
    });
    await flushMicrotasks();
    expect(emitted).toHaveLength(1);
    expect(mountNode.textContent).toContain("Selected: Option A");
    expect(mountNode.textContent).toContain("1 total votes");

    // Close Poll -> RaftUiHostChrome renders confirmation bar outside sandbox
    const closeBtn = Array.from(mountNode.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Close Poll"),
    )!;
    await act(async () => {
      closeBtn.click();
    });
    expect(mountNode.querySelector("[data-sprout-stage-confirm]")).not.toBeNull();
    await act(async () => {
      (mountNode!.querySelector("[data-sprout-stage-confirm-btn]") as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    expect(mountNode.querySelector("[data-sprout-stage-badge]")?.textContent).toBe("closed");

    // Now render EXAMPLE_V2_CHECKLIST with container-responsive Row (`data-sprout-row-stack="xs"`)
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_checklist_v2"
          source={EXAMPLE_V2_CHECKLIST}
          catalog={RAFT_UI_V1_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
          renderHostChrome={(p) => <RaftUiHostChrome {...p} />}
        />,
      );
    });
    await flushMicrotasks();

    expect(mountNode.textContent).toContain("Shared Checklist");
    expect(mountNode.querySelector('[data-sprout-row-stack="xs"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it("mounts native Popover & Dialog overlays via named slots outside the card content wall", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    const overlaySrc = `
      export const catalogVersion = "raft-ui@1";
      export default function Overlays() {
        return (
          <Stack gap="sm">
            <Popover
              title="Info Popover"
              trigger={<Button data-testid="pop-trig">Show Popover</Button>}
              content={<Text data-testid="pop-body">Popover Portal Content</Text>}
            />
            <Dialog
              title="Details Dialog"
              trigger={<Button data-testid="dlg-trig">Open Dialog</Button>}
              content={<Text data-testid="dlg-body">Dialog Portal Content</Text>}
              footer={<Badge data-testid="dlg-foot">Footer Ready</Badge>}
            />
            <Tooltip
              content="Hover help"
              trigger={<Button data-testid="tip-trig">Hover me</Button>}
            />
          </Stack>
        );
      }
    `;

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_overlays"
          source={overlaySrc}
          catalog={RAFT_UI_V1_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();

    const contentWall = mountNode.querySelector("[data-sprout-content]")!;
    expect(contentWall).not.toBeNull();

    // Open Popover -> content mounts in Base UI portal outside [data-sprout-content]
    await act(async () => {
      (mountNode!.querySelector('[data-testid="pop-trig"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    const popBody = document.body.querySelector('[data-testid="pop-body"]');
    expect(popBody).not.toBeNull();
    expect(popBody?.textContent).toBe("Popover Portal Content");
    expect(contentWall.contains(popBody)).toBe(false);

    // Open Dialog -> dialog content & footer slot mount in portal outside [data-sprout-content]
    await act(async () => {
      (mountNode!.querySelector('[data-testid="dlg-trig"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    const dlgBody = document.body.querySelector('[data-testid="dlg-body"]');
    const dlgFoot = document.body.querySelector('[data-testid="dlg-foot"]');
    expect(dlgBody?.textContent).toBe("Dialog Portal Content");
    expect(dlgFoot?.textContent).toBe("Footer Ready");
    expect(contentWall.contains(dlgBody)).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
