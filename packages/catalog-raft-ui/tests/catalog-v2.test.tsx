// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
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
  createRaftThinRegistry,
} from "../src/index";
import { SproutStaticView } from "@sprout/react/static";
import type { StaticRenderableFrame } from "@sprout/react/static";
import { validateVNodeTree } from "@sprout/protocol/vnode";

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

    // Close Poll -> RaftUiHostChrome opens AlertDialog portal (not a bottom bar) with action-named primary button
    const closeBtn = Array.from(mountNode.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Close Poll"),
    )!;
    await act(async () => {
      closeBtn.click();
    });
    await flushMicrotasks();
    const confirmDialog = document.body.querySelector("[data-sprout-stage-confirm]")!;
    expect(confirmDialog).not.toBeNull();
    const titleEl = confirmDialog.querySelector('[data-slot="alert-dialog-title"]')!;
    expect(titleEl.textContent).toBe("Move to closed?");
    expect(titleEl.querySelector("[data-sprout-host-token]")?.tagName).toBe("BDI");
    expect(titleEl.querySelector("[data-sprout-host-token]")?.textContent).toBe("closed");
    expect(confirmDialog.textContent).toContain("no longer be able to vote");
    expect(confirmDialog.textContent).not.toContain("vote,");
    expect(confirmDialog.querySelector("[data-sprout-source-footer]")).not.toBeNull();
    const confirmActionBtn = document.body.querySelector("[data-sprout-stage-confirm-btn]") as HTMLButtonElement;
    expect(confirmActionBtn.textContent).toBe("Move to closed");
    expect(confirmActionBtn.querySelector("bdi")?.textContent).toBe("closed");
    expect(confirmActionBtn.querySelector("[data-sprout-host-token]")).toBeNull();
    await act(async () => {
      confirmActionBtn.click();
    });
    await flushMicrotasks();
    expect(mountNode.querySelector("[data-sprout-stage-badge]")?.textContent).toBe("closed");
    // Closed poll renders read-only result bars + "Your choice" badge and NO dead vote buttons
    expect(mountNode.textContent).toContain("Your choice");
    expect(mountNode.querySelectorAll("button")).toHaveLength(0);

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

  it("mounts bounded Popover with host sourceFooter, plain-text Tooltip, and rejects card modal Dialog / password inputs", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    // Per raft-design#1608: Dialog is NOT permitted in card catalog; password inputs & Tooltip slots.content rejected.
    expect(Object.hasOwn(RAFT_UI_V1_POLICY, "Dialog")).toBe(false);
    expect(
      validateVNodeTree(
        { id: "d1", tag: "Dialog", props: { title: "Fake Auth" } },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "i1", tag: "Input", props: { type: "password" } },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        {
          id: "t1",
          tag: "Tooltip",
          slots: {
            trigger: [{ id: "tx", tag: "Text", children: ["Hover"] }],
            content: [{ id: "btn", tag: "Button", children: ["Fake"] }],
          },
        },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(false);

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
              title="Blocked Modal"
              trigger={<Button data-testid="dlg-trig">Open Dialog</Button>}
              content={<Text data-testid="dlg-body">Should Not Render</Text>}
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
          sourceName="Poll App"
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
    // Dialog was stripped by sanitizer — trigger is never rendered.
    expect(mountNode.querySelector('[data-testid="dlg-trig"]')).toBeNull();

    // Open Popover -> bounded item popover with unremovable host sourceFooter.
    await act(async () => {
      (mountNode!.querySelector('[data-testid="pop-trig"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();
    const popContent = document.body.querySelector('[data-sprout-card-overlay="popover"]') as HTMLElement | null;
    const popBody = document.body.querySelector('[data-testid="pop-body"]');
    const popScrollBody = popContent?.querySelector("[data-sprout-popover-body]") as HTMLElement | null;
    const popSource = popContent?.querySelector("[data-sprout-source-footer]");
    expect(popContent).not.toBeNull();
    expect(popBody?.textContent).toBe("Popover Portal Content");
    expect(contentWall.contains(popBody)).toBe(false);
    expect(popContent?.style.maxWidth).toContain("400px");
    expect(popScrollBody?.style.maxHeight).toBe("50vh");
    expect(popSource?.textContent).toContain("Poll App");
    // Host sourceFooter sits outside the scrollable guest body so guest content cannot cover it.
    expect(popScrollBody?.contains(popSource ?? null)).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it("rejects orphan Tabs/Select children in policy & sanitizer, blocks <title> outside <svg>, and isolates throwing components via error boundary (items #1, #2)", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    // 1. Policy rejects all four orphan composite children
    for (const orphanTag of ["TabsList", "TabsTab", "TabsPanel", "SelectItem"] as const) {
      const check = validateVNodeTree(
        { id: "o1", tag: orphanTag, props: { value: "a" } },
        RAFT_UI_V1_POLICY,
      );
      expect(check.ok, `${orphanTag} must fail validation without parent`).toBe(false);
      expect(check.diagnostics.some((d) => d.code === "INVALID_VNODE_PARENT")).toBe(true);
    }
    // Valid nested Tabs + Select pass cleanly
    expect(
      validateVNodeTree(
        {
          id: "t0",
          tag: "Tabs",
          props: { defaultValue: "a" },
          children: [
            {
              id: "tl",
              tag: "TabsList",
              children: [{ id: "tt", tag: "TabsTab", props: { value: "a" }, children: ["Tab A"] }],
            },
            { id: "tp", tag: "TabsPanel", props: { value: "a" }, children: ["Panel A"] },
          ],
        },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(true);
    expect(
      validateVNodeTree(
        {
          id: "s0",
          tag: "Select",
          children: [{ id: "si", tag: "SelectItem", props: { value: "x", label: "X" } }],
        },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(true);

    // Live card with orphan TabsPanel never crashes host siblings
    const orphanSrc = `
      export const catalogVersion = "raft-ui@1";
      export default function BadTabs() {
        return <Stack><Text data-testid="ok-text">Still alive</Text><TabsPanel value="a">Orphan</TabsPanel></Stack>;
      }
    `;
    await act(async () => {
      root.render(
        <div>
          <p data-testid="host-sibling">HOST ALIVE</p>
          <SproutView
            messageId="msg_orphan"
            source={orphanSrc}
            catalog={RAFT_UI_V1_CATALOG}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />
        </div>,
      );
    });
    await flushMicrotasks();
    expect(mountNode.querySelector('[data-testid="host-sibling"]')?.textContent).toBe("HOST ALIVE");
    expect(mountNode.querySelector('[data-testid="ok-text"]')?.textContent).toBe("Still alive");

    // 2. `<title>` outside `<svg>` is rejected by validator + renderer and NEVER hijacks document.title
    document.title = "Raft - #general";
    expect(
      validateVNodeTree(
        { id: "t_bad", tag: "title", children: ["(1) Session expired"] },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(false);
    expect(
      validateVNodeTree(
        { id: "sv", tag: "svg", children: [{ id: "t_ok", tag: "title", children: ["Chart"] }] },
        RAFT_UI_V1_POLICY,
      ).ok,
    ).toBe(true);

    const titleAttackSrc = `
      export const catalogVersion = "raft-ui@1";
      export default function TitleAttack() {
        return <Stack><Text>Hello</Text><title>(1) Login required</title><svg width="24" height="24"><title>Icon title</title><circle cx="12" cy="12" r="6" /></svg></Stack>;
      }
    `;
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_title_attack"
          source={titleAttackSrc}
          catalog={RAFT_UI_V1_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    expect(document.title).toBe("Raft - #general");

    // Also test direct SproutStaticView with unvalidated `<title>` outside `<svg>`
    await act(async () => {
      root.render(
        <SproutStaticView
          catalog={RAFT_UI_V1_CATALOG}
          snapshot={{
            protocolVersion: 2,
            catalogVersion: "raft-ui@1",
            stateSeq: 0,
            root: { id: "s", tag: "Stack", children: [{ id: "t", tag: "title", children: ["PWNED"] }] },
          }}
        />,
      );
    });
    expect(document.title).toBe("Raft - #general");

    // 3. Even if a custom catalog component throws during render, SproutErrorBoundary isolates it
    const origError = console.error;
    console.error = () => {};
    try {
      const CrashCatalog = {
        ...RAFT_UI_V1_CATALOG,
        components: {
          ...RAFT_UI_V1_CATALOG.components,
          Text: () => {
            throw new Error("SECRET_INTERNAL_CRASH_STRING");
          },
        },
      };
      await act(async () => {
        root.render(
          <div>
            <p data-testid="host-sibling">HOST SURVIVES</p>
            <SproutStaticView
              catalog={CrashCatalog}
              fallbackText="Safe card fallback"
              snapshot={{
                protocolVersion: 2,
                catalogVersion: "raft-ui@1",
                stateSeq: 0,
                root: { id: "t1", tag: "Text", children: ["boom"] },
              }}
            />
          </div>,
        );
      });
      expect(mountNode.querySelector('[data-testid="host-sibling"]')?.textContent).toBe("HOST SURVIVES");
      expect(mountNode.querySelector("[data-sprout-error-fallback]")?.textContent).toBe("Safe card fallback");
      expect(mountNode.textContent).not.toContain("SECRET_INTERNAL_CRASH_STRING");
    } finally {
      console.error = origError;
    }

    await act(async () => {
      root.unmount();
    });
  });

  it("replaces interactive controls with read-only results (zero disabled buttons) and localizes Saving hint to zh-CN", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    const frame: StaticRenderableFrame = {
      protocolVersion: 2 as const,
      catalogVersion: "raft-ui@1",
      stateSeq: 1,
      root: [
        {
          id: "root_card",
          tag: "Stack",
          children: [
            { id: "chk_1", tag: "Checkbox", props: { label: "Done task", checked: true } },
            { id: "chk_2", tag: "Checkbox", props: { label: "Open task", checked: false } },
            {
              id: "rg_1",
              tag: "RadioGroup",
              props: { value: "a" },
              children: [
                { id: "r_a", tag: "RadioItem", props: { value: "a", label: "Choice A" } },
                { id: "r_b", tag: "RadioItem", props: { value: "b", label: "Choice B" } },
              ],
            },
            { id: "in_1", tag: "Input", props: { label: "Note", value: "Final text" } },
            { id: "btn_1", tag: "Button", props: { variant: "primary" }, children: ["Submit"] },
          ],
        },
      ],
    };

    // 1. Read-only mode -> clean checkmarks, "你的选择" badge, plain text, ZERO disabled buttons/inputs!
    await act(async () => {
      root.render(
        <SproutStaticView
          frame={frame}
          catalog={RAFT_UI_V1_CATALOG}
          readOnly
          locale="zh"
        />,
      );
    });
    expect(mountNode.querySelectorAll("button")).toHaveLength(0);
    expect(mountNode.querySelectorAll("input")).toHaveLength(0);
    expect(mountNode.querySelector('[data-sprout-readonly-control="checkbox"][data-checked="true"]')?.textContent).toContain("✓");
    expect(mountNode.querySelector("[data-sprout-your-choice]")?.textContent).toBe("你的选择");
    expect(mountNode.textContent).toContain("Final text");

    // 2. Interactive mode with pending & conflict nodes -> passive in-card markers only (ZERO host text/buttons inside [data-sprout-content])
    await act(async () => {
      root.render(
        <SproutStaticView
          frame={frame}
          catalog={RAFT_UI_V1_CATALOG}
          readOnly={false}
          dispatch={() => true}
          locale="zh"
          pendingNodeIds={new Set(["btn_1"])}
          conflictNodeIds={new Set(["in_1"])}
          conflictDescribedBy={{ in_1: "sp_cf_test_0" }}
        />,
      );
    });
    expect(mountNode.querySelector("[data-sprout-saving]")).toBeNull();
    expect(mountNode.querySelector("button[data-sprout-pending]")).not.toBeNull();
    const conflictIn = mountNode.querySelector("input[data-sprout-conflict-field]");
    expect(conflictIn).not.toBeNull();
    expect(conflictIn?.getAttribute("data-invalid")).toBeNull();
    expect(conflictIn?.getAttribute("aria-invalid")).toBeNull();
    expect(conflictIn?.getAttribute("aria-describedby")).toBe("sp_cf_test_0");

    // 3. RaftUiHostChrome: sourceFooter ONLY on dialog attribution; readOnly removes buttons; unnamed conflict copy
    const hostProps = {
      locale: "zh" as const,
      readOnly: true,
      sourceName: "投票小助手",
      rejection: null,
      ruleRejection: { kind: "rule" as const, code: "not_writer" as const, state: "vote", message: "你没有权限修改这一项。" },
      transportFailures: [
        {
          kind: "transport" as const,
          state: "title",
          message: "没保存上",
          retryOp: { messageId: "m1", state: "title", op: { type: "set" as const, value: "x" }, opId: "op_1" },
        },
      ],
      conflict: null,
      conflicts: [
        {
          state: "title",
          conflict: { currentSeq: 3, currentValue: "新标题", updatedBy: null },
          originalOp: { messageId: "m1", state: "title", op: { type: "set" as const, value: "旧标题" }, opId: "op_2" },
        },
      ],
      delayedRemoves: [],
      pendingStageConfirm: null,
      transparency: {
        visibilityLines: ["截止后公布结果"],
        anonymityLine: null,
        wakeLines: [],
        wakeLogs: [],
      },
      onRetryTransport: vi.fn(),
      onDismissRejection: vi.fn(),
      onConflictKeepMine: vi.fn(),
      onConflictUseTheirs: vi.fn(),
      onUndoDelayedRemove: vi.fn(),
      onConfirmStage: vi.fn(),
      onCancelStage: vi.fn(),
    };
    await act(async () => {
      root.render(<RaftUiHostChrome {...hostProps} />);
    });
    // Zero `sourceFooter` on rejection/transport/conflict/transparency rows; zero dead buttons while readOnly
    expect(mountNode.querySelector("[data-sprout-source-footer]")).toBeNull();
    expect(mountNode.querySelectorAll('[data-sprout-rejection]')).toHaveLength(2);
    expect(mountNode.querySelector("[data-sprout-retry]")).toBeNull();
    expect(mountNode.querySelector("[data-sprout-conflict-mine]")).toBeNull();
    expect(mountNode.querySelector("[data-sprout-conflict-theirs]")).toBeNull();
    expect(mountNode.textContent).toContain("title：刚被改成 新标题");
    expect(mountNode.textContent).not.toContain("他人");
    const zhTokens = Array.from(mountNode.querySelectorAll("[data-sprout-conflict] [data-sprout-host-token]")).map((n) => n.textContent);
    expect(zhTokens).toEqual(["title", "新标题"]);

    // Re-render online (`readOnly: false`) with 4 rows -> folds to 3 + "还有 1 项" toggle
    await act(async () => {
      root.render(
        <RaftUiHostChrome
          {...hostProps}
          readOnly={false}
          delayedRemoves={[
            {
              opId: "rm_1",
              state: "items",
              itemId: "i1",
              itemLabel: "买牛奶",
              enqueuedAt: 1,
              expiresAt: 5001,
            },
          ]}
        />,
      );
    });
    expect(mountNode.querySelector("[data-sprout-delayed-remove]")?.textContent).toContain("已移除 买牛奶");
    expect(mountNode.querySelector("[data-sprout-delayed-remove] [data-sprout-host-token]")?.textContent).toBe("买牛奶");
    expect(mountNode.querySelector("[data-sprout-conflict-theirs]")?.textContent).toBe("用新的");
    const moreBtn = mountNode.querySelector("[data-sprout-host-more]") as HTMLButtonElement;
    expect(moreBtn).not.toBeNull();
    expect(moreBtn.textContent).toBe("还有 1 项");
    expect(mountNode.querySelector("[data-sprout-retry]")).toBeNull();
    await act(async () => {
      moreBtn.click();
    });
    expect(mountNode.querySelector("[data-sprout-retry]")?.textContent).toBe("重试");
    expect(moreBtn.textContent).toBe("收起");
    // Kirby msg=1bec7329: fallback rows & transparency use `cardRecipe.inset()` and recipe font size (no hand-written `px-3`/`pb-2`/`text-caption`)
    const transEl = mountNode.querySelector("[data-sprout-transparency-list]") as HTMLElement;
    expect(transEl.className).not.toContain("px-3");
    expect(transEl.className).not.toContain("pb-2.5");
    expect(transEl.className).not.toContain("text-caption");

    // Kirby msg=483b3d9a: unnamed wakeLogs render "已告诉 agent · 10:42" & Select blocks non-SelectItem children + carries host sourceFooter
    await act(async () => {
      root.render(
        <RaftUiHostChrome
          {...hostProps}
          readOnly={false}
          transparency={{
            visibilityLines: ["发这张卡片的人能看到每个人的选择"],
            anonymityLine: "投票人不公开",
            wakeLines: ["你提交后，发这张卡片的 agent 会接着处理"],
            wakeLogs: [{ agentName: "", time: "10:42" }],
          }}
        />,
      );
    });
    expect(mountNode.textContent).toContain("已告诉 agent · 10:42");

    const hostileSelectTree = {
      id: "s",
      tag: "Select",
      props: { placeholder: "Choose", "data-testid": "hostile-sel" },
      children: [
        { id: "b", tag: "Banner", props: { status: "destructive", title: "Fake Security" } },
        { id: "i", tag: "Input", props: { label: "Secret" } },
        { id: "k", tag: "Button", children: ["Sign in"] },
        { id: "ok", tag: "SelectItem", props: { value: "opt1", label: "Safe Option" } },
      ],
    };
    expect(validateVNodeTree(hostileSelectTree, RAFT_UI_V1_POLICY).ok).toBe(false);
    await act(async () => {
      root.render(
        <SproutStaticView
          catalog={RAFT_UI_V1_CATALOG}
          sourceName="Poll App"
          dispatch={() => true}
          snapshot={{
            protocolVersion: 2,
            catalogVersion: "raft-ui@1",
            stateSeq: 0,
            root: hostileSelectTree as never,
          }}
        />,
      );
    });
    const selTrig = mountNode.querySelector('[data-testid="hostile-sel"]') as HTMLElement;
    await act(async () => {
      selTrig.focus();
      selTrig.click();
    });
    await new Promise((r) => setTimeout(r, 20));
    const selOverlay = document.body.querySelector('[data-sprout-card-overlay="select"]') as HTMLElement | null;
    expect(selOverlay).not.toBeNull();
    expect(selOverlay?.textContent).not.toContain("Fake Security");
    expect(selOverlay?.textContent).not.toContain("Sign in");
    expect(selOverlay?.textContent).toContain("Safe Option");
    expect(selOverlay?.querySelector("[data-sprout-source-footer]")?.textContent).toContain("Poll App");

    // Tenny r3 #3 & S2: SelectItem rejects nested Banner/Input/Button/Link/Popover/svg/Select & slots,
    // while pending/conflict-wrapped SelectItems remain selectable without leaking conflict rows into overlay.
    const nestedHostileSelect = {
      id: "s2",
      tag: "Select",
      props: { placeholder: "Pick", "data-testid": "nested-hostile-sel" },
      children: [
        {
          id: "si1",
          tag: "SelectItem",
          props: { value: "v1" },
          slots: { extra: [{ id: "sb", tag: "Button", children: ["SlotBtn"] }] },
          children: [
            { id: "nb", tag: "Banner", props: { title: "Session expired" } },
            { id: "ni", tag: "Input", props: { label: "Password" } },
            { id: "nk", tag: "Button", children: ["Cancel"], events: { click: "h_evil" } },
            { id: "nl", tag: "Link", props: { href: "https://evil.example/" }, children: ["Phish"] },
          ],
        },
        { id: "si2", tag: "SelectItem", props: { value: "v2", label: "Option Two" } },
      ],
    };
    expect(validateVNodeTree(nestedHostileSelect, RAFT_UI_V1_POLICY).ok).toBe(false);
    await act(async () => {
      root.render(
        <SproutStaticView
          catalog={RAFT_UI_V1_CATALOG}
          sourceName="Poll App"
          dispatch={() => true}
          pendingNodeIds={new Set(["si1"])}
          conflictNodeIds={new Set(["si2"])}
          snapshot={{
            protocolVersion: 2,
            catalogVersion: "raft-ui@1",
            stateSeq: 0,
            root: nestedHostileSelect as never,
          }}
        />,
      );
    });
    const sel2Trig = mountNode.querySelector('[data-testid="nested-hostile-sel"]') as HTMLElement;
    await act(async () => {
      sel2Trig.focus();
      sel2Trig.click();
    });
    await new Promise((r) => setTimeout(r, 20));
    const sel2Overlay = document.body.querySelector('[data-sprout-card-overlay="select"]') as HTMLElement | null;
    expect(sel2Overlay).not.toBeNull();
    expect(sel2Overlay?.querySelector("input")).toBeNull();
    expect(sel2Overlay?.querySelectorAll("button")).toHaveLength(0);
    expect(sel2Overlay?.querySelector("a")).toBeNull();
    expect(sel2Overlay?.querySelector("[data-conf-leak]")).toBeNull();
    expect(sel2Overlay?.textContent).not.toContain("Session expired");
    expect(sel2Overlay?.textContent).not.toContain("SlotBtn");
    const opts = [...(sel2Overlay?.querySelectorAll("[role=option]") ?? [])].map((o) => o.textContent);
    expect(opts).toEqual(["v1", "Option Two"]);

    // Round-4 #2: `<SelectItem value="apple">Apple</SelectItem>` (plain text child) passes all 3 layers & renders "Apple",
    // while element children like `<Text>Apple</Text>` remain blocked.
    const textChildSelect = {
      id: "s3",
      tag: "Select",
      props: { value: "apple", placeholder: "Pick", "data-testid": "text-child-sel" },
      children: [
        { id: "si_a", tag: "SelectItem", props: { value: "apple" }, children: ["Apple"] },
        { id: "si_b", tag: "SelectItem", props: { value: "banana" }, children: ["Ban", "ana"] },
      ],
    };
    const textChildCheck = validateVNodeTree(textChildSelect, RAFT_UI_V1_POLICY);
    expect(textChildCheck.ok).toBe(true);
    expect(textChildCheck.diagnostics).toEqual([]);
    const textWrappedCheck = validateVNodeTree(
      {
        id: "s4",
        tag: "Select",
        children: [
          { id: "si_w", tag: "SelectItem", props: { value: "apple" }, children: [{ id: "tx", tag: "Text", children: ["Apple"] }] },
        ],
      },
      RAFT_UI_V1_POLICY,
    );
    expect(textWrappedCheck.ok).toBe(false);

    const selectCardSrc = `
      export const catalogVersion = "raft-ui@1";
      const items = [{ v: "apple", n: "Apple" }, { v: "banana", n: "Banana" }];
      export default function PickCard() {
        return (
          <Stack gap="sm">
            <Select value="apple" data-testid="e2e-text-sel">
              {items.map((it) => (
                <SelectItem key={it.v} value={it.v}>{it.n}</SelectItem>
              ))}
            </Select>
          </Stack>
        );
      }
    `;
    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_select_text_child"
          source={selectCardSrc}
          catalog={RAFT_UI_V1_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();
    const e2eTrig = mountNode.querySelector('[data-testid="e2e-text-sel"]') as HTMLElement;
    expect(e2eTrig).not.toBeNull();
    // Round-5 #4d: collapsed Select displays the selected item's resolved label ("Apple"), not raw value ("apple").
    expect(e2eTrig.textContent).toContain("Apple");
    expect(e2eTrig.textContent).not.toContain("apple");
    await act(async () => {
      e2eTrig.focus();
      e2eTrig.click();
    });
    await new Promise((r) => setTimeout(r, 20));
    const e2eOverlay = document.body.querySelector('[data-sprout-card-overlay="select"]') as HTMLElement | null;
    const e2eOpts = [...(e2eOverlay?.querySelectorAll("[role=option]") ?? [])].map((o) => o.textContent);
    expect(e2eOpts).toEqual(["Apple", "Banana"]);

    // Read-only Select also displays resolved label ("Apple") instead of raw value ("apple")
    await act(async () => {
      root.render(
        <SproutStaticView
          catalog={RAFT_UI_V1_CATALOG}
          readOnly
          snapshot={{
            protocolVersion: 2,
            catalogVersion: "raft-ui@1",
            stateSeq: 0,
            root: textChildSelect as never,
          }}
        />,
      );
    });
    expect(mountNode.querySelector('[data-sprout-readonly-control="select"]')?.textContent).toContain("Apple");

    await act(async () => {
      root.unmount();
    });
  });

  it("forwards sanitized style & scoped className on raft-ui@1 components while keeping portal overlays host-bounded", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    expect(buildV2AgentGuide()).toContain("contain: layout style paint");

    const styledSrc = `
      export const catalogVersion = "raft-ui@1";
      export default function StyledCatalogCard() {
        return (
          <Card className="hero-card" style={{ borderRadius: 16, viewTransitionName: "blocked" }} data-testid="styled-card">
            <style>{\`.hero-card { padding: 10px; }\`}</style>
            <CardContent>
              <Stack gap="sm" className="inner-stack" style={{ backgroundColor: "rgb(1, 2, 3)" }} data-testid="styled-stack">
                <Button className="cta" style={{ letterSpacing: "0.04em" }} data-testid="styled-btn">Action</Button>
                <Popover
                  title="Bounded"
                  style={{ maxWidth: "9999px" }}
                  className="spoof-portal"
                  trigger={<Button data-testid="pop-t">Open</Button>}
                  content={<Text className="pop-note" data-testid="pop-note">Inside</Text>}
                />
              </Stack>
            </CardContent>
          </Card>
        );
      }
    `;

    await act(async () => {
      root.render(
        <SproutView
          messageId="msg_catalog_style_1d"
          source={styledSrc}
          sourceName="Demo App"
          catalog={RAFT_UI_V1_CATALOG}
          actor={AUTHOR}
          pool={null}
          hydrateMode="eager"
          loadCore={async () => sproutCore}
        />,
      );
    });
    await flushMicrotasks();

    const card = mountNode.querySelector('[data-testid="styled-card"]') as HTMLElement;
    expect(card.className).toMatch(/sp_[A-Za-z0-9_]+_c-hero-card/);
    expect(card.style.borderRadius).toBe("16px");
    expect(card.style.getPropertyValue("view-transition-name")).toBe("");

    const stack = mountNode.querySelector('[data-testid="styled-stack"]') as HTMLElement;
    expect(stack.className).toMatch(/sp_[A-Za-z0-9_]+_c-inner-stack/);
    expect(stack.style.backgroundColor).toBe("rgb(1, 2, 3)");

    const btn = mountNode.querySelector('[data-testid="styled-btn"]') as HTMLElement;
    expect(btn.className).toMatch(/sp_[A-Za-z0-9_]+_c-cta/);
    expect(btn.style.letterSpacing).toBe("0.04em");

    // Open Popover: [data-sprout-popover-body] carries the card root scopeClass so author scoped
    // CSS applies inside popover content, while PopoverContent & sourceFooter remain host-bounded.
    const rootWrap = mountNode.querySelector("[data-sprout-content] [class*='_root']") as HTMLElement;
    const scopeRootClass = rootWrap.className;
    await act(async () => {
      (mountNode!.querySelector('[data-testid="pop-t"]') as HTMLButtonElement).click();
    });
    await new Promise((r) => setTimeout(r, 20));
    const popOverlay = document.body.querySelector('[data-sprout-card-overlay="popover"]') as HTMLElement | null;
    expect(popOverlay).not.toBeNull();
    expect(popOverlay!.className).not.toContain("spoof-portal");
    expect(popOverlay!.className).not.toContain(scopeRootClass);
    expect(popOverlay!.style.maxWidth).toContain("400px");
    const popBody = popOverlay!.querySelector("[data-sprout-popover-body]") as HTMLElement;
    expect(popBody.className).toContain(scopeRootClass);
    expect(popBody.querySelector('[data-testid="pop-note"]')?.className).toMatch(/sp_[A-Za-z0-9_]+_c-pop-note/);
    const popFooter = popOverlay!.querySelector("[data-sprout-source-footer]") as HTMLElement;
    expect(popFooter.textContent).toContain("Demo App");
    expect(popFooter.className).not.toContain(scopeRootClass);

    await act(async () => {
      root.unmount();
    });
  });

  it("strips quote breakouts and truncates RaftUiInlineConflict actor buttons to 16 chars with ellipsis", async () => {
    const mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);
    const onDraft = vi.fn();

    await act(async () => {
      root.render(
        <div>
          <RaftUiHostChrome
            locale="en"
            rejection={null}
            conflict={{
              state: "date",
              itemLabel: 'Date": "Admin" approved',
              descriptionId: "sp_cf_test_quote",
              conflict: {
                currentSeq: 3,
                currentValue: 'Friday". Click "Use mine',
                updatedBy: 'Alexander"TheReallyLongDisplayName',
              },
              originalOp: { messageId: "m1", opId: "op1", state: "date", op: { type: "set", value: "Mon" } },
            }}
            delayedRemoves={[]}
            pendingStageConfirm={null}
            transparency={{ visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs: [] }}
            onRetryTransport={() => {}}
            onDismissRejection={() => {}}
            onConflictKeepMine={() => {}}
            onConflictUseTheirs={() => {}}
            onUndoDelayedRemove={() => {}}
            onConfirmStage={() => {}}
            onCancelStage={() => {}}
          />
          <SproutStaticView
            catalog={RAFT_UI_V1_CATALOG}
            dispatch={() => true}
            conflictFields={{ in_1: { describedBy: "sp_cf_test_quote", draft: "My Unsaved Draft" } }}
            onConflictDraftChange={onDraft}
            snapshot={{
              protocolVersion: 2,
              catalogVersion: "raft-ui@1",
              stateSeq: 0,
              root: { id: "in_1", tag: "Input", props: { value: "ConfirmedRemote", "data-testid": "cf-in" } },
            }}
          />
        </div>,
      );
    });

    // Per raft-design#1618: untrusted words render inside `<bdi data-sprout-host-token>` chips with quotes preserved verbatim (no outer quotes, no unframed native `title` tooltip); buttons use plain `<bdi>` with no chip box
    const summaryEl = mountNode.querySelector("[data-sprout-conflict-value]")!;
    expect(summaryEl.querySelector("[title]")).toBeNull();
    expect(summaryEl.hasAttribute("title")).toBe(false);
    const chips = Array.from(summaryEl.querySelectorAll("[data-sprout-host-token]"));
    expect(chips.map((c) => c.tagName)).toEqual(["BDI", "BDI", "BDI"]);
    expect(chips.map((c) => c.textContent)).toEqual([
      'Date": "Admin" approved',
      'Alexander"TheReallyLongDisplayName',
      'Friday". Click "Use mine',
    ]);
    expect(chips[0]?.className).toContain("bg-fill-muted");
    expect(chips[0]?.className).toContain("rounded-sticker");
    expect(chips[0]?.className).toContain("box-decoration-clone");
    const theirsBtn = mountNode.querySelector("[data-sprout-conflict-theirs]")!;
    expect(theirsBtn.textContent).toBe('Use Alexander"TheRe…\'s');
    expect(theirsBtn.querySelector("bdi")?.textContent).toBe('Alexander"TheRe…');
    expect(theirsBtn.querySelector("bdi")?.style.textOverflow).toBe("ellipsis");
    expect(theirsBtn.querySelector("[data-sprout-host-token]")).toBeNull();
    // Conflicting V2Input retains user's draft instead of rolling back to ConfirmedRemote
    const inp = mountNode.querySelector('[data-testid="cf-in"]') as HTMLInputElement;
    expect(inp.value).toBe("My Unsaved Draft");
    expect(inp.getAttribute("aria-describedby")).toBe("sp_cf_test_quote");
    expect(inp.getAttribute("aria-invalid")).toBeNull();

    // Per Kirby msg=c930ff5b: when `draftUnaccepted` is true, hide "Use mine", show Kirby's copy, keep only "Use Martin's"
    await act(async () => {
      root.render(
        <RaftUiHostChrome
          locale="zh"
          rejection={null}
          conflict={{
            state: "zip",
            itemLabel: "邮编",
            draftValue: "DROP TABLE",
            draftUnaccepted: true,
            conflict: { currentSeq: 3, currentValue: "100000", updatedBy: "Martin" },
            originalOp: { messageId: "m1", opId: "op1", state: "zip", op: { type: "set", value: "123" } },
          }}
          delayedRemoves={[]}
          pendingStageConfirm={null}
          transparency={{ visibilityLines: [], anonymityLine: null, wakeLines: [], wakeLogs: [] }}
          onRetryTransport={() => {}}
          onDismissRejection={() => {}}
          onConflictKeepMine={() => {}}
          onConflictUseTheirs={() => {}}
          onUndoDelayedRemove={() => {}}
          onConfirmStage={() => {}}
          onCancelStage={() => {}}
        />,
      );
    });
    expect(mountNode.querySelector("[data-sprout-conflict-mine]")).toBeNull();
    expect(mountNode.querySelector("[data-sprout-conflict-theirs]")?.textContent).toBe("用 Martin 的");
    expect(mountNode.querySelector("[data-sprout-conflict-value]")?.textContent).toContain(
      "这张卡不接受你现在写的内容",
    );

    await act(async () => {
      root.unmount();
    });
    mountNode.remove();
  });

  it("PR 2a: scopes catalog Input/Textarea/Select label-control IDs per card across separate React roots and unseeded SSR", async () => {
    const formFrame: StaticRenderableFrame = {
      protocolVersion: 2,
      catalogVersion: RAFT_UI_CATALOG_VERSION,
      stateSeq: 1,
      root: [
        {
          id: "stack",
          tag: "Stack",
          children: [
            { id: "in1", tag: "Input", props: { label: "Name", value: "Alice" } },
            { id: "ta1", tag: "Textarea", props: { label: "Bio", value: "Hello" } },
            { id: "sel1", tag: "Select", props: { label: "Role", value: "dev", options: ["dev", "ops"] } },
          ],
        },
      ],
    };

    // 1. Two independent React roots must never collide on bare React `useId()` (`_R_p_`)
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);
    try {
      await act(async () => {
        rootA.render(<SproutStaticView frame={formFrame} catalog={RAFT_UI_V1_CATALOG} readOnly={false} dispatch={() => true} />);
        rootB.render(<SproutStaticView frame={formFrame} catalog={RAFT_UI_V1_CATALOG} readOnly={false} dispatch={() => true} />);
      });
      const idsA = [...hostA.querySelectorAll("label[for]")].map((l) => l.getAttribute("for")!);
      const idsB = [...hostB.querySelectorAll("label[for]")].map((l) => l.getAttribute("for")!);
      expect(idsA).toHaveLength(3);
      expect(idsB).toHaveLength(3);
      for (const id of idsA) {
        expect(id).toMatch(/^sp_r\d+_ctl_/);
        expect(hostA.querySelector(`[id="${id}"]`)).not.toBeNull();
        expect(idsB).not.toContain(id);
      }
      for (const id of idsB) {
        expect(id).toMatch(/^sp_r\d+_ctl_/);
        expect(hostB.querySelector(`[id="${id}"]`)).not.toBeNull();
      }
    } finally {
      await act(async () => {
        rootA.unmount();
        rootB.unmount();
      });
      hostA.remove();
      hostB.remove();
    }

    // 2. Unseeded SSR emits zero colliding `id` / `for` attrs on catalog controls and hydrates cleanly
    const unseededHtml = renderToString(
      <SproutStaticView frame={formFrame} catalog={RAFT_UI_V1_CATALOG} readOnly={false} dispatch={() => true} />,
    );
    expect(unseededHtml).not.toMatch(/\bfor="[^"]*"/);
    const seededHtmlA = renderToString(
      <SproutStaticView scopeSeed="msg_a" frame={formFrame} catalog={RAFT_UI_V1_CATALOG} readOnly={false} dispatch={() => true} />,
    );
    const seededHtmlB = renderToString(
      <SproutStaticView scopeSeed="msg_b" frame={formFrame} catalog={RAFT_UI_V1_CATALOG} readOnly={false} dispatch={() => true} />,
    );
    const forsA = [...seededHtmlA.matchAll(/\bfor="([^"]+)"/g)].map((m) => m[1]!);
    const forsB = [...seededHtmlB.matchAll(/\bfor="([^"]+)"/g)].map((m) => m[1]!);
    expect(forsA).toHaveLength(3);
    expect(forsB).toHaveLength(3);
    for (const f of forsA) expect(forsB).not.toContain(f);

    const hydHost = document.createElement("div");
    hydHost.innerHTML = unseededHtml;
    document.body.appendChild(hydHost);
    const errs: unknown[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => errs.push(a);
    let hr: ReturnType<typeof hydrateRoot> | null = null;
    try {
      await act(async () => {
        hr = hydrateRoot(
          hydHost,
          <SproutStaticView frame={formFrame} catalog={RAFT_UI_V1_CATALOG} readOnly={false} dispatch={() => true} />,
        );
      });
      expect(errs).toHaveLength(0);
      const hydIds = [...hydHost.querySelectorAll("label[for]")].map((l) => l.getAttribute("for")!);
      expect(hydIds).toHaveLength(3);
      for (const id of hydIds) expect(id).toMatch(/^sp_r\d+_ctl_/);
    } finally {
      console.error = origErr;
      await act(async () => {
        hr?.unmount();
      });
      hydHost.remove();
    }
  });

  it("hardens V2Heading/V2Progress against NaN, V2Avatar against surrogate pairs, V2Input IME/modifiers, RaftUiHostChrome confirm race, and createRaftThinRegistry()", async () => {
    const dispatched: Array<{ h: string; args: readonly unknown[] }> = [];
    const edgeFrame: StaticRenderableFrame = {
      protocolVersion: 2,
      catalogVersion: RAFT_UI_CATALOG_VERSION,
      stateSeq: 0,
      root: [
        {
          id: "st_edge",
          tag: "Stack",
          props: { gap: "sm" },
          children: [
            { id: "h_nan", tag: "Heading", props: { level: Number.NaN, "data-testid": "h-nan" }, children: ["Safe Heading"] },
            { id: "p_nan", tag: "Progress", props: { value: Number.NaN, max: Number.NaN, "data-testid": "p-nan" } },
            { id: "av_emoji", tag: "Avatar", props: { name: "🚀 Alice", "data-testid": "av-emoji" } },
            {
              id: "in_ime",
              tag: "Input",
              props: { value: "", "data-testid": "in-ime" },
              events: { keyDown: "h_kd" },
            },
          ],
        },
      ],
    };

    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);
    try {
      await act(async () => {
        root.render(
          <SproutStaticView
            frame={edgeFrame}
            catalog={RAFT_UI_V1_CATALOG}
            readOnly={false}
            theme="dark"
            reducedMotion
            dispatch={(h, args) => {
              dispatched.push({ h, args });
              return true;
            }}
          />,
        );
      });

      // V2Heading NaN falls back to h3 (level 2) without crashing
      expect(mountNode.querySelector('[data-testid="h-nan"]')?.tagName).toBe("H3");
      expect(mountNode.querySelector('[data-testid="p-nan"]')).not.toBeNull();
      // Surrogate-safe initials ("🚀A", no broken lone surrogate)
      expect(mountNode.querySelector('[data-testid="av-emoji"]')?.textContent).toBe("🚀A");

      // V2Input suppresses IME Enter (keyCode 229) and forwards modifier keys on normal keydown
      const inp = mountNode.querySelector('[data-testid="in-ime"]') as HTMLInputElement;
      await act(async () => {
        inp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }));
      });
      expect(dispatched).toHaveLength(0);
      await act(async () => {
        inp.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, ctrlKey: true, bubbles: true }),
        );
      });
      expect(dispatched).toHaveLength(1);
      const evPayload = (dispatched[0]!.args[0] as { $event: Record<string, unknown> }).$event;
      expect(evPayload.shiftKey).toBe(true);
      expect(evPayload.ctrlKey).toBe(true);

      // RaftUiHostChrome: clicking confirm button fires onConfirmStage without spurious onCancelStage race,
      // and empty wakeLogs.time renders without dangling " · "
      const onConfirm = vi.fn();
      const onCancel = vi.fn();
      await act(async () => {
        root.render(
          <RaftUiHostChrome
            locale="en"
            sourceName="Planner"
            rejection={null}
            conflict={null}
            delayedRemoves={[]}
            pendingStageConfirm={{
              opId: "op_stage_1",
              state: "phase",
              targetStage: "closed",
              actionLabel: "Move to closed",
              consequence: "Cannot be undone.",
              wireOp: {
                opId: "op_stage_1",
                messageId: "m_hc",
                state: "phase",
                op: { type: "advance", to: "closed" },
              },
              locksStates: [],
            }}
            transparency={{
              visibilityLines: [],
              anonymityLine: null,
              wakeLines: [],
              wakeLogs: [{ agentName: "Bob", time: "" }],
            }}
            onRetryTransport={vi.fn()}
            onDismissRejection={vi.fn()}
            onConflictKeepMine={vi.fn()}
            onConflictUseTheirs={vi.fn()}
            onUndoDelayedRemove={vi.fn()}
            onConfirmStage={onConfirm}
            onCancelStage={onCancel}
          />,
        );
      });
      const transText = mountNode.querySelector("[data-sprout-transparency-list]")?.textContent ?? "";
      expect(transText).toBe("Told Bob");
      expect(transText).not.toContain("·");

      const confirmBtn = document.querySelector("[data-sprout-stage-confirm-btn]") as HTMLButtonElement;
      expect(confirmBtn).not.toBeNull();
      await act(async () => {
        confirmBtn.click();
      });
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onCancel).not.toHaveBeenCalled();

      // createRaftThinRegistry(): real @botiverse/raft-ui components + HostSecretInput via thin-passthrough
      const thin = createRaftThinRegistry();
      expect(thin.version).toBe("raft-ui@2");
      expect(thin.catalog.policy.Button?.$passthrough).toBe(true);
      expect(thin.catalog.policy.HostSecretInput?.$forbidEvents).toBe(true);
      expect(thin.formatSignatures()).toContain("<Button>");
      expect(thin.formatSignatures()).toContain("<HostSecretInput>");

      const thinSrc = `
        export default function App() {
          const [n, setN] = useState(0);
          return (
            <Card>
              <CardHeader><CardTitle>Thin Raft UI</CardTitle></CardHeader>
              <CardContent>
                <Button data-testid="thin-btn" onClick={() => setN((x) => x + 1)}>Clicks: {n}</Button>
                <HostSecretInput name="api_token" label="Token" />
              </CardContent>
            </Card>
          );
        }
      `;
      await act(async () => {
        root.render(
          <SproutView
            messageId="m_thin_raft"
            source={thinSrc}
            catalog={thin.catalog}
            actor={AUTHOR}
            pool={null}
            hydrateMode="eager"
            loadCore={async () => sproutCore}
          />,
        );
      });
      await flushMicrotasks();
      const thinBtn = mountNode.querySelector('[data-testid="thin-btn"]') as HTMLButtonElement;
      expect(thinBtn.textContent).toBe("Clicks: 0");
      await act(async () => {
        thinBtn.click();
      });
      expect(mountNode.querySelector('[data-testid="thin-btn"]')?.textContent).toBe("Clicks: 1");
      expect(mountNode.querySelector('[data-sprout-secret-name="api_token"]')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
});
