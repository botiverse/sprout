/**
 * Statistical helpers, contract ablation builder, and Sprout code-block parser.
 */
import { buildAuthoringContract, measureContract } from "@sprout/core/ax";
import type { ContractMetrics } from "@sprout/core/ax";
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

const OUTPUT_FENCE_NOTE = `## Output Format
When you decide to render an interactive Sprout UI, put the component inside a single \`\`\`sprout code block. Otherwise reply in plain text, Markdown tables, or ordinary code blocks (do not use a \`\`\`sprout block).`;

export function buildVariantContract(
  variant: AblationVariant,
  opts: { componentNames?: readonly string[]; includeOutputFormat?: boolean } = {},
): { prompt: string; contractOnly: string; metrics: ContractMetrics } {
  const contractOnly = buildAuthoringContract({
    includeWhenToRender: variant !== "V0" && variant !== "V1-no-B1",
    includeHostComm: variant !== "V0" && variant !== "V1-no-B2",
    includeStylingFloor: variant !== "V0" && variant !== "V1-no-B3",
    componentNames: opts.componentNames,
    example: variant === "V1+Ex" ? SINGLE_EXAMPLE_SNIPPET : undefined,
  });
  const prompt = opts.includeOutputFormat === false
    ? contractOnly
    : `${contractOnly}\n\n${OUTPUT_FENCE_NOTE}`;
  return {
    prompt,
    contractOnly,
    metrics: measureContract(contractOnly),
  };
}

/**
 * Extracts the first `sprout` (or fallback `tsx`/`jsx` with `export default`) fenced code block
 * from a model response. Returns `null` when the model answered in prose/table/ordinary code.
 */
export function extractSproutBlock(reply: string): string | null {
  const sproutRe = /```(?:sprout|genui)\s*\n([\s\S]*?)```/i;
  const match = sproutRe.exec(reply);
  if (match && match[1]?.trim()) return match[1].trim();
  return null;
}

/**
 * Extracts code for Suite B / C where the prompt explicitly expects a Sprout component
 * (accepts ```sprout first, or falls back to a ```tsx/```jsx block exporting a default component).
 */
export function extractComponentCode(reply: string): string | null {
  const direct = extractSproutBlock(reply);
  if (direct) return direct;
  const fallbackRe = /```(?:tsx|jsx|javascript|typescript|js|ts)?\s*\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fallbackRe.exec(reply)) !== null) {
    const code = m[1]?.trim() ?? "";
    if (/export\s+default\s+/.test(code)) return code;
  }
  return null;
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

export function fmtWilson(w: WilsonInterval): string {
  if (w.n === 0) return "n/a (0/0)";
  return `${fmtPct(w.rate)} (${w.k}/${w.n}, 95% CI ${fmtPct(w.low)}–${fmtPct(w.high)})`;
}
