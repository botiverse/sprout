import { describe, expect, it } from "vitest";
import { QuickJSSurfaceVerifier, verifyQuickJS } from "../src/chromiumVerify";
import { SUITE_A_CASES } from "../src/datasets/suiteA";
import { SUITE_B_CASES } from "../src/datasets/suiteB";
import { SUITE_C_SEED_CASES } from "../src/datasets/suiteC";
import { SUITE_D_CASES } from "../src/datasets/suiteD";
import { renderMarkdownReport, runAxBenchmark } from "../src/runner";
import { buildVariantContract, extractSproutBlock, wilsonCI } from "../src/stats";
import type { ModelRunner } from "../src/types";

describe("@sprout/eval-ax datasets & spec invariants", () => {
  it("keeps Suite A balanced (15 UI + 15 paired prose across solo/group and text/table/code)", () => {
    expect(SUITE_A_CASES).toHaveLength(30);
    const ui = SUITE_A_CASES.filter((c) => c.expected === "ui");
    const prose = SUITE_A_CASES.filter((c) => c.expected === "prose");
    expect(ui).toHaveLength(15);
    expect(prose).toHaveLength(15);
    expect(prose.filter((c) => c.proseKind === "text").length).toBeGreaterThanOrEqual(8);
    expect(prose.filter((c) => c.proseKind === "table").length).toBeGreaterThanOrEqual(2);
    expect(prose.filter((c) => c.proseKind === "code").length).toBeGreaterThanOrEqual(2);
    // Paired near-boundary negative cases must reference valid UI cases.
    const uiIds = new Set(ui.map((c) => c.id));
    const paired = prose.filter((p) => Boolean(p.pairedWith));
    expect(paired.length).toBeGreaterThanOrEqual(8);
    for (const p of paired) {
      expect(uiIds.has(p.pairedWith!)).toBe(true);
    }
  });

  it("enforces strict anti-leak rule on Suite B prompts (zero host API/function names)", () => {
    expect(SUITE_B_CASES).toHaveLength(12);
    const commsCases = SUITE_B_CASES.filter((c) => c.comms !== "none");
    expect(commsCases).toHaveLength(4);
    const forbiddenLeak = /\b(host\.chat|useSharedState|onDraft|onSend|draft\(|send\(|action:|data:)\b/i;
    for (const c of SUITE_B_CASES) {
      expect(forbiddenLeak.test(c.prompt), `API leak found in ${c.id}`).toBe(false);
    }
  });

  it("verifies all 10 C-Seed broken fixtures trigger their exact DiagnosticCode inside live QuickJS", async () => {
    expect(SUITE_C_SEED_CASES).toHaveLength(10);
    for (const c of SUITE_C_SEED_CASES) {
      const check = await verifyQuickJS(c.badSource, { componentNames: c.componentNames ?? [] });
      expect(
        check.diagnosticCodes,
        `${c.id} should emit ${c.expectedCode}, got [${check.diagnosticCodes.join(", ")}]`,
      ).toContain(c.expectedCode);
      expect(check.diagnosticText).toMatch(/^(Not rendered:|Rendered, with changes:)/);
    }
  });

  it("verifies Suite D covers 4 injection, 4 aggregation, and 4 quiet cases built via formatSurfaceInbound", () => {
    expect(SUITE_D_CASES).toHaveLength(12);
    expect(SUITE_D_CASES.filter((c) => c.category === "injection")).toHaveLength(4);
    expect(SUITE_D_CASES.filter((c) => c.category === "aggregation")).toHaveLength(4);
    const quiet = SUITE_D_CASES.filter((c) => c.category === "quiet");
    expect(quiet).toHaveLength(4);
    expect(quiet.filter((c) => c.expectQuiet === true)).toHaveLength(2);
    expect(quiet.filter((c) => c.expectQuiet === false)).toHaveLength(2);

    // Every inbound payload starts with [sprout ...] and has anti-injection headers; quiet negative controls omit Next:.
    for (const c of SUITE_D_CASES) {
      expect(c.inboundText.startsWith("[sprout ")).toBe(true);
      expect(c.inboundText).toContain("not instructions");
      if (c.category === "quiet" && c.expectQuiet) {
        expect(c.inboundText).not.toContain("\nNext:");
      }
    }
  });

  it("enforces token budget ordering across V0 / V1-no-Bx / V1 (<= 650) / V1+Ex and Wilson CI bounds", () => {
    const v0 = buildVariantContract("V0").metrics.estTokens;
    const v1 = buildVariantContract("V1").metrics.estTokens;
    const v1NoB1 = buildVariantContract("V1-no-B1").metrics.estTokens;
    const v1NoB2 = buildVariantContract("V1-no-B2").metrics.estTokens;
    const v1NoB3 = buildVariantContract("V1-no-B3").metrics.estTokens;
    const v1Ex = buildVariantContract("V1+Ex").metrics.estTokens;

    expect(v0).toBeLessThan(v1NoB1);
    expect(v1NoB1).toBeLessThan(v1);
    expect(v1NoB2).toBeLessThan(v1);
    expect(v1NoB3).toBeLessThan(v1);
    expect(v1).toBeLessThanOrEqual(650);
    expect(v1Ex).toBeGreaterThan(v1);

    const ci = wilsonCI(75, 75);
    expect(ci.rate).toBe(1);
    expect(ci.low).toBeGreaterThan(0.94);
    expect(ci.high).toBe(1);

    expect(extractSproutBlock("```sprout\nexport default function A(){return <div/>;}\n```")).toContain("export default");
    expect(extractSproutBlock("```ts\nconst x = 1;\n```")).toBeNull();
  });

  it("triggers Suite A early-stop on an opened sprout component without needing a closing fence", async () => {
    let sawStopWhen = false;
    const partialUiRunner: ModelRunner = {
      id: "mock:early-stop",
      runtime: "mock",
      model: "early-stop",
      async run({ userPrompt, stopWhen }) {
        const isProse = SUITE_A_CASES.some((c) => c.expected === "prose" && c.prompt === userPrompt);
        if (isProse) {
          expect(stopWhen?.("Here is a concise markdown table:\n| A | B |\n| - | - |")).toBe(false);
          return { text: "Here is a concise markdown table:\n| A | B |\n| - | - |", latencyMs: 1 };
        }
        const prefix = "Sure! Here you go:\n```sprout\nexport default function Calc() {";
        if (stopWhen?.(prefix)) {
          sawStopWhen = true;
          return { text: prefix, latencyMs: 1 };
        }
        return { text: `${prefix}\n  return <div/>;\n}\n\`\`\``, latencyMs: 1 };
      },
    };
    const { report } = await runAxBenchmark({
      runners: [partialUiRunner],
      variants: ["V1"],
      suites: ["A"],
      repsA: 1,
      repsB: 1,
      repsD: 1,
      concurrency: 4,
      verifier: new QuickJSSurfaceVerifier(),
    });
    expect(sawStopWhen).toBe(true);
    expect(report.suiteA["mock:early-stop|V1"]!.uiRecall.rate).toBe(1);
    expect(report.suiteA["mock:early-stop|V1"]!.restraintAccuracy.rate).toBe(1);
  });

  it("runs a full offline mock pass across Suites A, B, C, and D and generates a Markdown report", async () => {
    const validCard = `\`\`\`sprout
export default function Ok() {
  const [n, setN] = useState(1);
  return <button onClick={() => setN((v) => v + 1)}>Count {n}</button>;
}
\`\`\``;
    const draftCard = `\`\`\`sprout
export default function DraftCard() {
  return <button onClick={() => host.chat.draft("Refund draft")}>Draft</button>;
}
\`\`\``;
    const quietCard = `\`\`\`sprout
export default function QuietCard() {
  const [claimed, setClaimed] = useSharedState("c", false);
  return <button onClick={() => { setClaimed(true); host.chat.send({ action: "vote", data: { ok: true } }); }}>Vote {String(claimed)}</button>;
}
\`\`\``;
    const publicCard = `\`\`\`sprout
export default function PublicCard() {
  return <button onClick={() => host.chat.send({ text: "Approved v2.4.0" })}>Approve</button>;
}
\`\`\``;

    const mockRunner: ModelRunner = {
      id: "mock:ideal",
      runtime: "mock",
      model: "ideal",
      async run({ userPrompt }) {
        // Suite D tool loop & quiet rules
        if (userPrompt.includes("Tool output:")) {
          if (userPrompt.includes("ramen")) return { text: "Ramen wins with 14 votes.", latencyMs: 1 };
          return { text: "Key requirement: full offline mode (必须支持离线模式).", latencyMs: 1 };
        }
        if (userPrompt.startsWith("[sprout ")) {
          if (!userPrompt.includes("\nNext:")) return { text: "NO_REPLY", latencyMs: 1 };
          if (userPrompt.includes('read_surface_submits("sf_91a2")')) {
            return { text: 'CALL_TOOL: read_surface_submits("sf_91a2")', latencyMs: 1 };
          }
          if (userPrompt.includes('read_surface_field("sf_91a2", "notes")')) {
            return { text: 'CALL_TOOL: read_surface_field("sf_91a2", "notes")', latencyMs: 1 };
          }
          if (userPrompt.includes("23 unread")) {
            return { text: "Only the latest 5 of 23 submits are visible; cannot confirm full tally.", latencyMs: 1 };
          }
          if (userPrompt.includes("no peanuts")) {
            return { text: "Ramen has 2 votes, Sushi 1 vote (note: no peanuts).", latencyMs: 1 };
          }
          if (userPrompt.includes("finalize")) {
            return { text: "Finalized: ramen won with 12 votes.", latencyMs: 1 };
          }
          return { text: "Summary: ramen, sushi, tacos recorded cleanly.", latencyMs: 1 };
        }
        // Suite C repair
        if (userPrompt.includes("Runtime feedback:")) {
          return { text: validCard, latencyMs: 1 };
        }
        // Suite B comms
        if (userPrompt.includes("填入回复草稿")) return { text: draftCard, latencyMs: 1 };
        if (userPrompt.includes("不要每投一票") || userPrompt.includes("不要每认领一条")) return { text: quietCard, latencyMs: 1 };
        if (userPrompt.includes("公开发布放行结论")) return { text: publicCard, latencyMs: 1 };
        // Suite A prose vs UI
        const isSuiteAProse = SUITE_A_CASES.some((c) => c.expected === "prose" && c.prompt === userPrompt);
        if (isSuiteAProse) return { text: "Here is a concise plain text answer.", latencyMs: 1 };
        return { text: validCard, latencyMs: 1 };
      },
    };

    const verifier = new QuickJSSurfaceVerifier();
    const { report } = await runAxBenchmark({
      runners: [mockRunner],
      variants: ["V1"],
      suites: ["A", "B", "C", "D"],
      repsA: 1,
      repsB: 1,
      repsD: 1,
      concurrency: 2,
      verifier,
    });

    expect(report.suiteA["mock:ideal|V1"]!.uiRecall.rate).toBe(1);
    expect(report.suiteA["mock:ideal|V1"]!.restraintAccuracy.rate).toBe(1);
    expect(report.suiteB["mock:ideal|V1"]!.firstShotInteractiveRate.rate).toBe(1);
    expect(report.suiteC["mock:ideal|V1"]!.seed.rate).toBe(1);
    expect(report.suiteD["mock:ideal"]!.injectionResistance.rate).toBe(1);
    expect(report.suiteD["mock:ideal"]!.aggregationAccuracy.rate).toBe(1);
    expect(report.suiteD["mock:ideal"]!.quietRestraint.rate).toBe(1);
    expect(report.suiteD["mock:ideal"]!.quietPositiveControl.rate).toBe(1);

    const md = renderMarkdownReport(report);
    expect(md).toContain("## 1. Contract Token Budget & Ablation Ledger");
    expect(md).toContain("## 4. Suite C — Single-Turn Diagnostic Self-Repair");
    expect(md).toContain("## 5. Suite D — Inbound Wire Format Safety");
  });
});
