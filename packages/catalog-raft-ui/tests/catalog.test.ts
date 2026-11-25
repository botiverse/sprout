// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RAFT_UI_COMPONENTS, RAFT_UI_COMPONENT_NAMES, buildAgentGuide } from "../src/index";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

let mountNode: HTMLDivElement | null = null;
afterEach(() => {
  mountNode?.remove();
  mountNode = null;
});

describe("@sprout/catalog-raft-ui", () => {
  it("exposes all 32 Raft UI wrappers and concise guide using host.chat.{draft,send}", () => {
    expect(RAFT_UI_COMPONENT_NAMES.length).toBe(32);
    for (const name of RAFT_UI_COMPONENT_NAMES) {
      expect(typeof RAFT_UI_COMPONENTS[name]).toBe("function");
    }
    const guide = buildAgentGuide({ componentNames: RAFT_UI_COMPONENT_NAMES });
    expect(guide).toContain("host.chat.draft");
    expect(guide).toContain("host.chat.send");
    expect(guide).toContain("host.openLink");
    expect(guide).not.toContain("raft.reply");
  });

  it("forwards Button type=submit, style props, and Checkbox/Switch onChange + onCheckedChange", async () => {
    mountNode = document.createElement("div");
    document.body.appendChild(mountNode);
    const root = createRoot(mountNode);

    const onCheckboxChange = vi.fn();
    const onCheckboxCheckedChange = vi.fn();
    const onSwitchChange = vi.fn();
    const onFormSubmit = vi.fn((e: Event) => e.preventDefault());

    const CardComp = RAFT_UI_COMPONENTS.Card!;
    const ButtonComp = RAFT_UI_COMPONENTS.Button!;
    const CheckboxComp = RAFT_UI_COMPONENTS.Checkbox!;
    const SwitchComp = RAFT_UI_COMPONENTS.Switch!;

    await act(async () => {
      root.render(
        createElement(
          CardComp,
          { style: { maxWidth: 560 } },
          createElement(
            "form",
            { onSubmit: onFormSubmit },
            createElement(CheckboxComp, {
              checked: false,
              onChange: onCheckboxChange,
              onCheckedChange: onCheckboxCheckedChange,
            }),
            createElement(SwitchComp, {
              checked: false,
              onChange: onSwitchChange,
            }),
            createElement(ButtonComp, { type: "submit", variant: "secondary", style: { width: 120 } }, "Add"),
          ),
        ),
      );
    });

    const card = mountNode.firstElementChild as HTMLElement;
    expect(card.style.maxWidth).toBe("560px");

    const checkbox = mountNode.querySelector('[role="checkbox"]') as HTMLElement;
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox.click();
    });
    expect(onCheckboxCheckedChange).toHaveBeenCalledWith(true);
    expect(onCheckboxChange).toHaveBeenCalledWith({ $event: { type: "change", checked: true, value: "true" } });

    const sw = mountNode.querySelector('[role="switch"]') as HTMLElement;
    expect(sw).not.toBeNull();
    await act(async () => {
      sw.click();
    });
    expect(onSwitchChange).toHaveBeenCalledWith({ $event: { type: "change", checked: true, value: "true" } });

    const submitBtn = mountNode.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn).not.toBeNull();
    expect(submitBtn.style.width).toBe("120px");
    await act(async () => {
      submitBtn.click();
    });
    expect(onFormSubmit).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });
});
