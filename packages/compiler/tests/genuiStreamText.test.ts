import { describe, expect, it } from "vitest";
import { streamDisplayText } from "../src/index";
import { EXAMPLES } from "../../../test-fixtures/genuiExamples";

describe("streamDisplayText", () => {
  it("holds back a fence line that is still arriving", () => {
    expect(streamDisplayText("Hello\n\n`")).toBe("Hello\n");
    expect(streamDisplayText("Hello\n\n```gen")).toBe("Hello\n");
    expect(streamDisplayText("Hello\n\n```genui")).toBe("Hello\n");
    expect(streamDisplayText("Hello\n\n```genui\n")).toBe("Hello\n\n```genui");
    expect(streamDisplayText("Hello `co")).toBe("Hello `co");
    expect(streamDisplayText("Hello\n`code` and")).toBe("Hello\n`code` and");
  });

  it("inside an open fence: drops the first backticks of the closing line and trailing blank lines", () => {
    expect(streamDisplayText("```genui\nconst a = 1;\n\n")).toBe("```genui\nconst a = 1;");
    expect(streamDisplayText("```genui\nconst a = 1;\n``")).toBe("```genui\nconst a = 1;");
    expect(streamDisplayText("```genui\nconst a = 1;\n```")).toBe("```genui\nconst a = 1;\n```");
    expect(streamDisplayText("```genui\nconst a = `x`;\n```\n\nDone")).toBe("```genui\nconst a = `x`;\n```\n\nDone");
  });

  it("is the whole text once the message is complete", () => {
    for (const example of EXAMPLES) expect(streamDisplayText(example.message)).toBe(example.message);
  });
});
