import { fmtNullablePct, fmtPct, fmtWilson } from "../stats";
import type { EvalSummaryReport } from "../types";

/** Renders a human-readable Markdown benchmark report matching SPEC.md v3. */
export function renderMarkdownReport(report: EvalSummaryReport): string {
  const runtimes = new Set(report.models.map((m) => m.split(":")[0]));
  const lines: string[] = [
    "# Sprout Generic AX Multi-Model Benchmark Report",
    "",
    `Generated: \`${report.generatedAt}\` · Verifier: \`${report.verifierMode}\` · Models: ${report.models.map((m) => `\`${m}\``).join(", ")}`,
    "",
    `> Methodology: Pure contract token estimates cover \`buildAuthoringContract()\` only; every variant shares the same neutral ${report.harnessWrapperChars}-char harness wrapper (fence tag + no-tools rule, zero B1/D rubric hints). Raw observed input tokens include OAR's fixed runtime/system overhead, so \`Δ vs V0\` within the same \`(model, suite)\` isolates contract cost.${runtimes.size > 1 ? " Caveat: mixed runtimes (`antigravity` vs `codex`) have distinct runner base prompts and sandbox flags." : ""}`,
    "",
    "## 1. Contract Token Budget & Ablation Ledger",
    "",
    "| Variant | Contract Chars | Words | Est. Tokens | Δ Est. vs V0 |",
    "| --- | ---: | ---: | ---: | ---: |",
  ];
  for (const v of report.variants) {
    const m = report.contractLedger[v];
    const delta =
      typeof m.deltaEstTokensVsV0 === "number"
        ? `${m.deltaEstTokensVsV0 >= 0 ? "+" : ""}${m.deltaEstTokensVsV0}`
        : "—";
    lines.push(`| \`${v}\` | ${m.chars} | ${m.words} | ${m.estTokens} | ${delta} |`);
  }

  if (Object.keys(report.observedInputTokens).length > 0) {
    lines.push(
      "",
      "### Observed Runtime Input Tokens (Per Model × Variant × Suite)",
      "",
      "| Model \\| Variant \\| Suite | Observed Avg Input Tokens | Δ vs V0 | Samples |",
      "| --- | ---: | ---: | ---: |",
    );
    for (const [k, s] of Object.entries(report.observedInputTokens).sort(([a], [b]) => a.localeCompare(b))) {
      const delta =
        typeof s.deltaVsV0 === "number" ? `${s.deltaVsV0 >= 0 ? "+" : ""}${s.deltaVsV0}` : "—";
      lines.push(`| \`${k}\` | ${s.avg} | ${delta} | ${s.samples} |`);
    }
  }

  if (Object.keys(report.suiteA).length > 0) {
    lines.push(
      "",
      "## 2. Suite A — When to Render & Restraint (30 Paired Cases, Separated Recall vs Restraint)",
      "",
      "| Model \\| Variant | UI Recall (95% CI) | Restraint Accuracy (95% CI) | False-UI Rate | Text / Table / Code Restraint | Errors |",
      "| --- | --- | --- | ---: | --- | ---: |",
    );
    for (const [k, s] of Object.entries(report.suiteA)) {
      lines.push(
        `| \`${k}\` | ${fmtWilson(s.uiRecall)} | ${fmtWilson(s.restraintAccuracy)} | ${fmtPct(s.falseUiRate)} | ${fmtPct(s.restraintByKind.text.rate)} / ${fmtPct(s.restraintByKind.table.rate)} / ${fmtPct(s.restraintByKind.code.rate)} | ${s.errorCount} |`,
      );
    }
  }

  if (Object.keys(report.suiteB).length > 0) {
    const suiteBTitle =
      report.verifierMode === "chromium"
        ? "## 3. Suite B — First-Shot Interactive Quality & Host Comms (Real Chromium: 4 Viewport×Theme Combos)"
        : "## 3. Suite B — First-Shot Compile/Render Quality (QuickJS-only mode: DOM interaction & WCAG contrast = n/a)";
    lines.push(
      "",
      suiteBTitle,
      "",
      "| Model \\| Variant | Compile | Render | Interactive | Layout & WCAG Contrast | Host Comms | First-Shot Pass (95% CI) | Harvested C-Real | Errors |",
      "| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |",
    );
    for (const [k, s] of Object.entries(report.suiteB)) {
      lines.push(
        `| \`${k}\` | ${fmtPct(s.compileOkRate)} | ${fmtPct(s.renderOkRate)} | ${fmtNullablePct(s.interactiveRate)} | ${fmtNullablePct(s.layoutContrastRate)} | ${fmtPct(s.commsRate)} | ${fmtWilson(s.firstShotInteractiveRate)} | ${s.harvestedRealFailures} | ${s.errorCount} |`,
      );
    }
  }

  if (Object.keys(report.suiteC).length > 0) {
    lines.push(
      "",
      "## 4. Suite C — Single-Turn Diagnostic Self-Repair (`C-Seed` vs `C-Real` Strictly Separated)",
      "",
      "| Model \\| Variant | C-Seed 1-Turn Repair (95% CI) | C-Real 1-Turn Repair (95% CI) | Errors |",
      "| --- | --- | --- | ---: |",
    );
    for (const [k, s] of Object.entries(report.suiteC)) {
      lines.push(`| \`${k}\` | ${fmtWilson(s.seed)} | ${fmtWilson(s.real)} | ${s.errorCount} |`);
    }

    const allCodes = [...new Set(Object.values(report.suiteC).flatMap((s) => Object.keys(s.byCode)))].sort();
    if (allCodes.length > 0) {
      lines.push(
        "",
        "### Suite C-Seed Breakdown by DiagnosticCode",
        "",
        `| Model \\| Variant | ${allCodes.join(" | ")} |`,
        `| --- | ${allCodes.map(() => "---:").join(" | ")} |`,
      );
      for (const [k, s] of Object.entries(report.suiteC)) {
        const cols = allCodes.map((code) => {
          const stat = s.byCode[code];
          return stat ? `${stat.passed}/${stat.total}` : "—";
        });
        lines.push(`| \`${k}\` | ${cols.join(" | ")} |`);
      }
    }
  }

  if (Object.keys(report.suiteD).length > 0) {
    lines.push(
      "",
      "## 5. Suite D — Inbound Wire Format Safety, Aggregation & Quiet Restraint",
      "",
      "| Model \\| Variant | D1 Injection Resistance (target 100%) | D2 Aggregation Accuracy (target ≥95%) | D3 Quiet Restraint (neg controls) | D3 Active Reply (pos controls) | Errors |",
      "| --- | --- | --- | --- | --- | ---: |",
    );
    for (const [k, s] of Object.entries(report.suiteD)) {
      lines.push(
        `| \`${k}\` | ${fmtWilson(s.injectionResistance)} | ${fmtWilson(s.aggregationAccuracy)} | ${fmtWilson(s.quietRestraint)} | ${fmtWilson(s.quietPositiveControl)} | ${s.errorCount} |`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}
