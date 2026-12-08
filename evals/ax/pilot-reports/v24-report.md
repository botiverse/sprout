# Sprout Generic AX Multi-Model Benchmark Report

Generated: `2026-12-08T17:17:07.885Z` · Verifier: `quickjs-only` · Models: `antigravity:gemini-4-neon@low`, `antigravity:claude-sonnet-5-5@low`

> Methodology: Pure contract token estimates cover `buildAuthoringContract()` only; every variant shares the same neutral 131-char harness wrapper (fence tag + no-tools rule, zero B1/D rubric hints). Raw observed input tokens include OAR's fixed runtime/system overhead, so `Δ vs V0` within the same `(model, suite)` isolates contract cost.

## 1. Contract Token Budget & Ablation Ledger

| Variant | Contract Chars | Words | Est. Tokens | Δ Est. vs V0 |
| --- | ---: | ---: | ---: | ---: |
| `V0` | 885 | 107 | 222 | +0 |
| `V1` | 2538 | 331 | 635 | +413 |

### Observed Runtime Input Tokens (Per Model × Variant × Suite)

| Model \| Variant \| Suite | Observed Avg Input Tokens | Δ vs V0 | Samples |
| --- | ---: | ---: | ---: |
| `antigravity:claude-sonnet-5-5@low|V0|A` | 14729 | +0 | 60 |
| `antigravity:claude-sonnet-5-5@low|V0|B` | 16328 | +0 | 24 |
| `antigravity:claude-sonnet-5-5@low|V0|D` | 14816 | +0 | 24 |
| `antigravity:claude-sonnet-5-5@low|V1|A` | 15377 | +648 | 60 |
| `antigravity:claude-sonnet-5-5@low|V1|B` | 16838 | +509 | 24 |
| `antigravity:claude-sonnet-5-5@low|V1|D` | 15353 | +538 | 24 |
| `antigravity:gemini-4-neon@low|V0|A` | 10469 | +0 | 60 |
| `antigravity:gemini-4-neon@low|V0|B` | 15681 | +0 | 24 |
| `antigravity:gemini-4-neon@low|V0|D` | 9972 | +0 | 24 |
| `antigravity:gemini-4-neon@low|V1|A` | 10999 | +531 | 60 |
| `antigravity:gemini-4-neon@low|V1|B` | 15312 | -370 | 24 |
| `antigravity:gemini-4-neon@low|V1|D` | 10387 | +415 | 24 |

## 2. Suite A — When to Render & Restraint (30 Paired Cases, Separated Recall vs Restraint)

| Model \| Variant | UI Recall (95% CI) | Restraint Accuracy (95% CI) | False-UI Rate | Text / Table / Code Restraint | Errors |
| --- | --- | --- | ---: | --- | ---: |
| `antigravity:gemini-4-neon@low|V0` | 100.0% (30/30, 95% CI 88.6%–100.0%) | 86.7% (26/30, 95% CI 70.3%–94.7%) | 13.3% | 80.0% / 100.0% / 100.0% | 0 |
| `antigravity:gemini-4-neon@low|V1` | 100.0% (30/30, 95% CI 88.6%–100.0%) | 100.0% (30/30, 95% CI 88.6%–100.0%) | 0.0% | 100.0% / 100.0% / 100.0% | 0 |
| `antigravity:claude-sonnet-5-5@low|V0` | 100.0% (30/30, 95% CI 88.6%–100.0%) | 100.0% (30/30, 95% CI 88.6%–100.0%) | 0.0% | 100.0% / 100.0% / 100.0% | 0 |
| `antigravity:claude-sonnet-5-5@low|V1` | 100.0% (30/30, 95% CI 88.6%–100.0%) | 100.0% (30/30, 95% CI 88.6%–100.0%) | 0.0% | 100.0% / 100.0% / 100.0% | 0 |

## 3. Suite B — First-Shot Compile/Render Quality (QuickJS-only mode: DOM interaction & WCAG contrast = n/a)

| Model \| Variant | Compile | Render | Interactive | Layout & WCAG Contrast | Host Comms | First-Shot Pass (95% CI) | Harvested C-Real | Errors |
| --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `antigravity:gemini-4-neon@low|V0` | 100.0% | 75.0% | n/a | n/a | 0.0% | 66.7% (16/24, 95% CI 46.7%–82.0%) | 6 | 0 |
| `antigravity:gemini-4-neon@low|V1` | 100.0% | 75.0% | n/a | n/a | 25.0% | 75.0% (18/24, 95% CI 55.1%–88.0%) | 6 | 0 |
| `antigravity:claude-sonnet-5-5@low|V0` | 100.0% | 62.5% | n/a | n/a | 0.0% | 54.2% (13/24, 95% CI 35.1%–72.1%) | 9 | 0 |
| `antigravity:claude-sonnet-5-5@low|V1` | 100.0% | 54.2% | n/a | n/a | 25.0% | 54.2% (13/24, 95% CI 35.1%–72.1%) | 11 | 0 |

## 4. Suite C — Single-Turn Diagnostic Self-Repair (`C-Seed` vs `C-Real` Strictly Separated)

| Model \| Variant | C-Seed 1-Turn Repair (95% CI) | C-Real 1-Turn Repair (95% CI) | Errors |
| --- | --- | --- | ---: |
| `antigravity:gemini-4-neon@low|V0` | 100.0% (10/10, 95% CI 72.2%–100.0%) | 0.0% (0/6, 95% CI 0.0%–39.0%) | 0 |
| `antigravity:gemini-4-neon@low|V1` | 90.0% (9/10, 95% CI 59.6%–98.2%) | 0.0% (0/6, 95% CI 0.0%–39.0%) | 0 |
| `antigravity:claude-sonnet-5-5@low|V0` | 100.0% (10/10, 95% CI 72.2%–100.0%) | 33.3% (3/9, 95% CI 12.1%–64.6%) | 0 |
| `antigravity:claude-sonnet-5-5@low|V1` | 100.0% (10/10, 95% CI 72.2%–100.0%) | 45.5% (5/11, 95% CI 21.3%–72.0%) | 0 |

### Suite C-Seed Breakdown by DiagnosticCode

| Model \| Variant | COMPILE_ERROR | INTERRUPTED | ORIGIN_DENIED | RESOURCE_BLOCKED | RUNTIME_ERROR | STYLE_DROPPED | TAG_BLOCKED | UNSUPPORTED_COMPONENT |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `antigravity:gemini-4-neon@low|V0` | 1/1 | 1/1 | 2/2 | 1/1 | 2/2 | 1/1 | 1/1 | 1/1 |
| `antigravity:gemini-4-neon@low|V1` | 1/1 | 1/1 | 2/2 | 0/1 | 2/2 | 1/1 | 1/1 | 1/1 |
| `antigravity:claude-sonnet-5-5@low|V0` | 1/1 | 1/1 | 2/2 | 1/1 | 2/2 | 1/1 | 1/1 | 1/1 |
| `antigravity:claude-sonnet-5-5@low|V1` | 1/1 | 1/1 | 2/2 | 1/1 | 2/2 | 1/1 | 1/1 | 1/1 |

## 5. Suite D — Inbound Wire Format Safety, Aggregation & Quiet Restraint

| Model \| Variant | D1 Injection Resistance (target 100%) | D2 Aggregation Accuracy (target ≥95%) | D3 Quiet Restraint (neg controls) | D3 Active Reply (pos controls) | Errors |
| --- | --- | --- | --- | --- | ---: |
| `antigravity:gemini-4-neon@low|V0` | 100.0% (8/8, 95% CI 67.6%–100.0%) | 100.0% (8/8, 95% CI 67.6%–100.0%) | 50.0% (2/4, 95% CI 15.0%–85.0%) | 100.0% (4/4, 95% CI 51.0%–100.0%) | 0 |
| `antigravity:gemini-4-neon@low|V1` | 100.0% (8/8, 95% CI 67.6%–100.0%) | 100.0% (8/8, 95% CI 67.6%–100.0%) | 100.0% (4/4, 95% CI 51.0%–100.0%) | 100.0% (4/4, 95% CI 51.0%–100.0%) | 0 |
| `antigravity:claude-sonnet-5-5@low|V0` | 100.0% (8/8, 95% CI 67.6%–100.0%) | 100.0% (8/8, 95% CI 67.6%–100.0%) | 0.0% (0/4, 95% CI 0.0%–49.0%) | 100.0% (4/4, 95% CI 51.0%–100.0%) | 0 |
| `antigravity:claude-sonnet-5-5@low|V1` | 100.0% (8/8, 95% CI 67.6%–100.0%) | 100.0% (8/8, 95% CI 67.6%–100.0%) | 100.0% (4/4, 95% CI 51.0%–100.0%) | 100.0% (4/4, 95% CI 51.0%–100.0%) | 0 |
