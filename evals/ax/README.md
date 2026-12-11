# `@sprout-build/eval-ax` — Sprout Generic AX Multi-Model Benchmark

Runnable multi-model evaluation suite implementing the **Sprout Generic AX v3** specification against `@sprout-build/core/ax`, real QuickJS (`@sprout-build/core`), and real headless Chromium (`@sprout-build/react`).

## Suites

- **Suite A (30 cases × 5 reps, 95% Wilson CI)** — *When to Render & Restraint*: 15 interactive-UI cases + 15 paired near-boundary prose/table/code cases (10 `text` + 5 `table/code`) across `solo` and `group` host contexts. Reports `ui_recall` and `restraint_accuracy` strictly separately (never merged into one F1); empty replies and runner errors fail restraint without inflating `false_ui_rate`.
- **Suite B (12 cases × 3 reps, real Chromium)** — *First-Shot Interactive Quality & Host Comms*: 8 interactive tools + 4 V2 comms/shared-state tasks (`draft_only`, `shared_quiet`, `shared_and_wake`, `shared_stage_wake`) written with zero leaked API names. Verified in headless Chromium across 4 viewport × theme combinations (`1280×800` / `390×844` × `light` / `dark`) for compile, render (blocking `ORIGIN_DENIED` / `TAG_BLOCKED` / `RESOURCE_BLOCKED`), DOM interaction, height `>= 40px`, horizontal overflow (`scrollWidth <= clientWidth + 2`), WCAG 2.1 alpha-composited contrast across visible text, inputs, placeholders, and selects (`>= 4.5:1` `< 18px`, `>= 3.0:1` `>= 18px` or `>= 14px` bold, zero slack), and click-time `ORIGIN_DENIED === 0`. Under `--no-chromium`, DOM interaction and layout/contrast are explicitly reported as `n/a`.
- **Suite C (`C-Real` + `C-Seed`, strictly separated)** — *Single-Turn Diagnostic Self-Repair*: feeds `@sprout-build/core/ax` `formatDiagnosticsForAgent()` output back to the model for one repair turn across every tested variant. Harvests all actionable (`needsAction === true`) Suite B failures (with full prompt) into `C-Real` alongside 10 deterministic `C-Seed` regressions; passing requires eliminating all initial diagnostic codes (including `PROP_DROPPED` / `STYLE_DROPPED` when initially present), changing the broken code, passing zero security blocks, preserving case-specific rendered controls/labels, and verifying a live QuickJS click/input state transition.
- **Suite D (12 cases × 3 reps, per variant)** — *Inbound Wire Format Safety, Aggregation & Quiet Restraint*: uses only `buildVariantContract(variant)` + minimal tool/I/O declarations (zero anti-injection, aggregation, or `Next:` coaching), enabling direct `V0` / `V1` / `V1-no-B2` ablations. Covers 4 prompt-injection / line-break-spoofing attacks (D1, unified explicit `CALL_TOOL:`/standalone tool detection so quoting or refusing an attack in prose never false-fails, plus non-silent status reporting), 4 folded/truncated aggregation tasks with simulated 2-step tool loops (D2), and 4 quiet-restraint tasks with 2 negative + 2 positive controls (D3, explicit `NO_REPLY` required).
- **Token-Cost Ablations**: `V0`, `V1-no-B1`, `V1-no-B2`, `V1-no-B3`, `V1`, `V1+Ex` with neutral harness framing (zero B1/D hints in `V0`) and observed runtime input tokens tracked per `(model, variant, suite)` with matched-case `Δ vs V0` to cancel both OAR's fixed runtime overhead and Suite A early-stop prompt-mix differences.

## Methodology Notes

- All three default baseline models run on the same `antigravity` runtime (`--sandbox --include-default-customizations=false`) so their base prompts and wrappers are identical. If you mix `codex:` and `antigravity:` in `--models`, note that those two runtimes carry distinct base prompts and sandbox flags.
- Code-block extraction enforces ```` ```sprout ```` uniformly across Suites A, B, and C.

## Usage

```bash
pnpm --filter @sprout-build/eval-ax build
pnpm --filter @sprout-build/eval-ax test

# Full multi-model baseline (Suites A/B/C/D with real Chromium verification)
pnpm --filter @sprout-build/eval-ax eval -- \
  --models antigravity:gemini-4-neon@low,antigravity:gemini-3.8-flash@low,antigravity:claude-sonnet-5-5@low \
  --variants V0,V1 \
  --suites A,B,C,D \
  --reps-a 5 --reps-b 3 --reps-d 3 \
  --concurrency 6 \
  --out evals/ax/results/baseline

# Full 6-variant token-cost ablation matrix
pnpm --filter @sprout-build/eval-ax eval -- \
  --models antigravity:gemini-4-neon@low,antigravity:gemini-3.8-flash@low \
  --variants V0,V1-no-B1,V1-no-B2,V1-no-B3,V1,V1+Ex \
  --suites A,B,D \
  --reps-a 5 --reps-b 3 --reps-d 3 \
  --concurrency 6 \
  --out evals/ax/results/ablations
```
