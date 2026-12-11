/**
 * Statistical helpers, contract ablation builder, and unified Sprout code-block parser.
 */
import { buildV2AuthoringContract, measureContract } from "@sprout-build/core/ax";
import type { ContractMetrics } from "@sprout-build/core/ax";
import type { AblationVariant, WilsonInterval } from "./types";

/** Concise single worked example used exclusively for the `V1+Ex` token ablation (~140 est tokens). */
export const SINGLE_EXAMPLE_SNIPPET = `\`\`\`sprout
export default function TipCalc() {
  const [bill, setBill] = useState(120);
  const [pct, setPct] = useState(15);
  const total = (bill * (1 + pct / 100)).toFixed(2);
  return (
    <div style={{ display: "grid", gap: 10, padding: 12, borderRadius: 10, border: "1px solid var(--sprout-border)", background: "var(--sprout-bg-raised)", color: "var(--sprout-fg)" }}>
      <label>Bill: <input type="number" value={bill} onChange={(e) => setBill(Number(e.target.value) || 0)} /></label>
      <label>Tip {pct}%: <input type="range" min={0} max={30} value={pct} onChange={(e) => setPct(Number(e.target.value))} /></label>
      <strong>Total: \${total}</strong>
    </div>
  );
}
\`\`\``;

/**
 * Minimal neutral fence specification shared across all variants (including V0).
 * Deliberately contains ZERO "when to render" or "otherwise reply in prose" guidance
 * so V0 stays an uncontaminated baseline for B1 restraint ablations.
 */
export const NEUTRAL_FENCE_NOTE = "Format: wrap Sprout component code in a ```sprout fence.";

export function buildVariantContract(
  variant: AblationVariant,
  opts: { componentNames?: readonly string[]; includeOutputFormat?: boolean } = {},
): { prompt: string; contractOnly: string; metrics: ContractMetrics } {
  const contractOnly = buildV2AuthoringContract({
    includeWhenToRender: variant !== "V0" && variant !== "V1-no-B1",
    includeHostComm: variant !== "V0" && variant !== "V1-no-B2",
    includeStylingFloor: variant !== "V0" && variant !== "V1-no-B3",
    componentNames: opts.componentNames,
    example: variant === "V1+Ex" ? SINGLE_EXAMPLE_SNIPPET : undefined,
  });
  const prompt =
    opts.includeOutputFormat === false
      ? contractOnly
      : `${contractOnly}\n\n${NEUTRAL_FENCE_NOTE}`;
  return {
    prompt,
    contractOnly,
    metrics: measureContract(contractOnly),
  };
}

/**
 * Extracts the first `sprout` (or `genui` alias) fenced code block from a model response.
 * Used uniformly across Suites A, B, and C so output-format grading is 100% consistent.
 */
export function extractSproutBlock(reply: string): string | null {
  const sproutRe = /```(?:sprout|genui)\s*\n([\s\S]*?)```/i;
  const match = sproutRe.exec(reply);
  if (match && match[1]?.trim()) return match[1].trim();
  return null;
}

/** Alias kept for clarity; enforces the exact same ```sprout fence rule as Suite A. */
export function extractComponentCode(reply: string): string | null {
  return extractSproutBlock(reply);
}

/**
 * Computes the 95% Wilson score confidence interval for binomial proportion k / n.
 */
export function wilsonCI(k: number, n: number, z = 1.959963984540054): WilsonInterval {
  if (n <= 0) return { k: 0, n: 0, rate: 0, low: 0, high: 0 };
  const p = k / n;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  return {
    k,
    n,
    rate: p,
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

export function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

export function fmtNullablePct(rate: number | null): string {
  return rate === null ? "n/a" : fmtPct(rate);
}

export function fmtWilson(w: WilsonInterval): string {
  if (w.n === 0) return "n/a (0/0)";
  return `${fmtPct(w.rate)} (${w.k}/${w.n}, 95% CI ${fmtPct(w.low)}–${fmtPct(w.high)})`;
}
