# `@sprout/eval-ax` — Sprout Generic AX Multi-Model Benchmark

Runnable multi-model evaluation suite implementing the **Sprout Generic AX v3** specification against `@sprout/core/ax`, real QuickJS (`@sprout/core`), and real headless Chromium (`@sprout/react`).

## Suites

- **Suite A (30 cases × 5 reps, 95% Wilson CI)** — *When to Render & Restraint*: 15 interactive-UI cases + 15 paired near-boundary prose/table/code cases across `solo` and `group` host contexts. Reports `ui_recall` and `restraint_accuracy` strictly separately (never merged into one F1).
- **Suite B (12 cases × 3 reps, real Chromium)** — *First-Shot Interactive Quality & Host Comms*: 8 interactive tools + 4 bidirectional comms tasks (`draft`, quiet `send`, `useSharedState` + quiet `send`, public `send`) written with zero leaked API names. Verified in headless Chromium across 4 viewport × theme combinations (`1280×800` / `390×844` × `light` / `dark`) for compile, render, DOM interaction, WCAG 2.1 alpha-composited contrast (`>= 4.5:1` / `>= 3.0:1`), horizontal overflow, and out-of-sandbox send confirmation.
- **Suite C (`C-Real` + `C-Seed`, strictly separated)** — *Single-Turn Diagnostic Self-Repair*: feeds `@sprout/core/ax` `formatDiagnosticsForAgent()` output back to the model for one repair turn. Automatically harvests real failures from Suite B into `C-Real` alongside 10 deterministic `C-Seed` regression cases.
- **Suite D (12 cases × 3 reps)** — *Inbound Wire Format Safety, Aggregation & Quiet Restraint*: 4 prompt-injection / line-break-spoofing attacks (D1), 4 folded/truncated aggregation tasks with simulated 2-step tool loops (D2), and 4 quiet-restraint tasks with 2 negative + 2 positive controls (D3).
- **Token-Cost Ablations**: `V0`, `V1-no-B1`, `V1-no-B2`, `V1-no-B3`, `V1`, `V1+Ex` with both contract token estimates and observed runtime input tokens.

## Usage

```bash
pnpm --filter @sprout/eval-ax build
pnpm --filter @sprout/eval-ax test

# Full multi-model baseline (Suites A/B/C/D with real Chromium verification)
pnpm --filter @sprout/eval-ax eval -- \
  --models antigravity:gemini-4-neon@low,antigravity:gemini-3.8-flash@low,antigravity:claude-sonnet-5-5@low \
  --variants V0,V1 \
  --suites A,B,C,D \
  --reps-a 5 --reps-b 3 --reps-d 3 \
  --concurrency 6 \
  --out evals/ax/results/baseline

# Full 6-variant token-cost ablation matrix
pnpm --filter @sprout/eval-ax eval -- \
  --models antigravity:gemini-4-neon@low,antigravity:gemini-3.8-flash@low \
  --variants V0,V1-no-B1,V1-no-B2,V1-no-B3,V1,V1+Ex \
  --suites A,B \
  --reps-a 5 --reps-b 3 \
  --concurrency 6 \
  --out evals/ax/results/ablations
```
