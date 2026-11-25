import { describe, expect, it } from "vitest";
import { RAFT_UI_COMPONENTS, RAFT_UI_COMPONENT_NAMES, buildAgentGuide } from "../src/index";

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
});
